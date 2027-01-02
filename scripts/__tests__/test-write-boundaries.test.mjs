import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deriveScriptTests, scanTestSource } from '../lib/test-write-boundaries.mjs';

const TEST_DIRECTORY = join(import.meta.dirname, '.');
let cachedScriptTests;

function scriptTests() {
  cachedScriptTests ??= deriveScriptTests(TEST_DIRECTORY);
  return cachedScriptTests;
}

const REVIEWED = {
  'disposal-index-custody.test.mjs': {
    scope:
      'Creates disposable Git repositories and owned task worktrees under the OS temporary directory. The disposal subprocess can only target the fixture; its index, files and refs are verified before cleanup.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=1 filesystem-write:renameSync=1 filesystem-write:rmSync=3 filesystem-write:writeFileSync=13 subprocess:execFileSync=1 subprocess:spawnSync=1`,
  },
  'pe165-tonal-measurement.test.mjs': {
    scope: 'Builds images in memory and reads the protocol file; no filesystem writes, subprocess or network access.',
    patterns: '',
  },
  'review-preview-custody.test.mjs': {
    scope:
      'Creates and removes unique OS temporary Git repositories and linked worktrees for read-only custody fixtures. All Git commands, including commits and merges, are confined to those fixtures.',
    patterns:
      'subprocess:execFileSync=2 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=23 filesystem-write:rmSync=2 filesystem-write:mkdirSync=2 filesystem-write:utimesSync=4 filesystem-write:chmodSync=1 filesystem-write:symlinkSync=2',
  },
  'named-unit-proof.test.mjs': {
    scope:
      'Uses synthetic in-memory flatted Vitest reports and provenance; no filesystem, subprocess, network or database access.',
    patterns: '',
  },
  'audit-merge-loss.test.mjs': {
    scope:
      'Creates and removes disposable OS temporary Git repositories for merge history fixtures. Git and the audit CLI run against those repositories; no project refs or files are written.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 filesystem-write:writeFileSync=1 subprocess:spawnSync=1`,
  },
  'protection-profile.test.mjs': {
    scope:
      'Disposable repositories and a local bare remote in unique OS temporary directories. Tests copy scripts and hooks, provision profiles, and write fixture changes, custom hooks and symlinks, and two preload scripts that make a hook write fail or stop the setup process inside the fixture. No production repository or network is accessed.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:rmSync=5 filesystem-write:mkdtempSync=1 subprocess:spawnSync=1 filesystem-write:cpSync=3 filesystem-write:writeFileSync=44 filesystem-write:symlinkSync=1`,
  },
  'assert-worktree.test.mjs': {
    scope:
      'Checkout policy assertions and a read of package.json; stale registration tests create disposable Git fleets under unique OS temporary directories, run Git and the guard only against those fixtures with inherited Git routing variables removed, then remove the fixture. The guard touches only its fixture activity marker. One further test creates a single disposable repository the same way and removes it.',
    patterns: `filesystem-write:mkdtempSync=2 subprocess:execFileSync=3 filesystem-write:writeFileSync=3 filesystem-write:rmSync=2`,
  },
  'review-cli.test.mjs': {
    scope:
      'CLI command tests over unique OS temporary directories removed after each test: spec files and a material file are written there, one test rewrites a packet file there to prove an identical re-enqueue leaves it alone, one writes an inbox answer file there for the submit and ingest commands, and the journal is created there; no model, King or network is reached (publish only prints statements).',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=5`,
  },
  'review-controller.test.mjs': {
    scope:
      'Controller tests with a fake reviewer and a fake spawned pool process over journals in unique OS temporary directories removed after each test; two tests overwrite a packet file inside that directory to prove a corrupted or substituted packet is parked.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=2`,
  },
  'review-journal.test.mjs': {
    scope:
      'Journal tests in unique OS temporary directories removed after each test; tests write stale, competing or guard lock files (one backdates the timestamps of a stale guard), a corrupt journal and torn or unterminated journal tails there to prove lock takeover and torn-tail recovery.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=8 filesystem-write:appendFileSync=2 filesystem-write:utimesSync=1`,
  },
  'review-store-recovery.test.mjs': {
    scope:
      'Packet store tests in unique OS temporary directories removed after each test; tests write spec files, truncate, damage or replace packet files and make one kept-copy path a directory there, and a partial node:fs mock refuses one write, sync or rename of the store temporary file. No child processes or network.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=7 filesystem-write:mkdirSync=1`,
  },
  'review-builder.test.mjs': {
    scope:
      'Builder tests create a throwaway git repository in a unique OS temporary directory per test, commit a few small files with a fixed test identity and signing off (including files with non-ASCII names, names shaped like git pathspec magic, and one ref shaped like an option that must be refused), read its history through git, and remove the directory after each test; nothing outside that directory, no network and no real repository is touched.',
    patterns: `filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 filesystem-write:writeFileSync=6 filesystem-write:rmSync=1`,
  },
  'review-ticket.test.mjs': {
    scope:
      'Per-ticket gate, inbox and slot tests over journals and inbox folders in unique OS temporary directories removed after each test; tests write a non-JSON file, a file of an unknown kind and a regular file named rejected into an inbox there to prove each is refused or retained with a trace; reviewers are fake in-memory functions, so no model, King or network is reached.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=2 filesystem-write:rmSync=1 filesystem-write:writeFileSync=4`,
  },
  'review-packet.test.mjs': {
    scope:
      'Pure string and hash tests of packet building, prompts and verdict parsing; nothing touches the filesystem, network or environment.',
    patterns: ``,
  },
  'review-publisher.test.mjs': {
    scope:
      'Receipt, SQL-rendering and metrics tests over journals in unique OS temporary directories removed after each test; King is a fake in-memory object, so nothing reaches a database or the network.',
    patterns: `filesystem-write:mkdtempSync=4 filesystem-write:rmSync=1`,
  },
  'review-queue.test.mjs': {
    scope:
      'Pure in-memory board and planner tests with an injected clock and timers; the CLI tests pass a fake reader and writer, so nothing touches the filesystem or the environment.',
    patterns: ``,
  },
  'pr-ci-qualification.test.mjs': {
    scope:
      'Creates one disposable Git repository in a unique OS temporary directory, with scrubbed Git configuration, fixture identity and disabled hooks. Commits, merges, and all fixture file writes are confined to that repository; GitHub transport and checkout provenance are in-memory observations. The fixture is removed after the suite.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=5 subprocess:execFileSync=1 filesystem-write:mkdirSync=1 filesystem-write:rmSync=1`,
  },
  'named-path-receipt.test.mjs': {
    scope:
      'Creates and removes a disposable Git repository in a unique OS temporary directory. Git fixture commands and file writes target that directory only; the receipt reader is exercised without network access or writes to the project repository.',
    patterns: `subprocess:execFileSync=2 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=1 filesystem-write:rmSync=1`,
  },
  'review-dossier.test.mjs': {
    scope:
      'Disposable bare and working git repositories under unique OS temporary directories, removed after each test (one is a shallow clone of another); the module under test only reads them, which the tests prove by comparing a snapshot of every file before and after; every git child runs with an explicit repository path; spy, helper, marker and stand-in git programs (small shell scripts and a node wrapper that sleep, print, fail, are killed or cut or garble diff-tree output, to prove timeouts, output caps and failures are reported as holds) live in their own temporary directories; the object files that three tests delete belong to fixture repositories created by the same test; the output-directory test creates its new, empty and one-file directories inside its own temporary directory; one test sets and restores a few process.env variables around a single call.',
    patterns: `filesystem-write:rmSync=5 filesystem-write:mkdtempSync=3 subprocess:execFileSync=7 filesystem-write:writeFileSync=22 filesystem-write:chmodSync=10 process-env-write:assignment:<computed>=2 process-env-write:delete:<computed>=1`,
  },
  'check-export-baseline-provenance.test.mjs': {
    scope:
      'Disposable git repositories under unique OS temporary directories, removed after each test (one is a shallow clone of another); the git children run with cwd set to them; the extra rmSync/symlinkSync calls swap fixture baselines or provenance.json for symlinks, or delete a fixture provenance.json, inside those directories. GIT_DIR is set to a decoy and restored in a finally block to prove it is ignored.',
    patterns: `filesystem-write:rmSync=5 subprocess:execFileSync=1 filesystem-write:mkdtempSync=2 filesystem-write:mkdirSync=1 filesystem-write:writeFileSync=1 filesystem-write:symlinkSync=3 process-env-write:assignment:GIT_DIR=2 process-env-write:delete:GIT_DIR=1`,
  },
  'gate-smoke.test.mjs': {
    scope:
      'Pure functions over in-memory report objects, plus reads of the repository test files the smoke manifest names; the test performs no write, network or subprocess operations.',
    patterns: ``,
  },
  'module-reachability.test.mjs': {
    scope:
      'Pure functions over in-memory fixture trees (strings in a Map); the test performs no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'push-gate-stamp.test.mjs': {
    scope:
      'Pass-stamp tests over disposable git repositories (and one linked worktree) in unique OS temporary directories, removed after each test; the git children run there with a fixed test identity and nothing is pushed. Stamps (and the stale, in-flight and blocking files the pruning and write-failure tests plant) are written under each throwaway repository git directory, never the real one; the hook tests write stub node and npm scripts and a call log in their own temporary directory, and the CLI tests run the repository stamp script against a throwaway repository; replace refs, index flags and merge conflicts are created with git inside those repositories.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 filesystem-write:writeFileSync=25 filesystem-write:mkdirSync=2 filesystem-write:utimesSync=1 subprocess:spawnSync=3`,
  },
  'dispatch-validator.test.mjs': {
    scope:
      'Pure functions and an in-memory command-line harness (injected reader and writers over strings); the only filesystem access is reading its own two source files to assert they import no database, network or write API.',
    patterns: ``,
  },
  'dispatch-validator-input-integrity.test.mjs': {
    scope:
      'Pure functions over in-memory snapshot objects; the test performs no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'king-retrieval-evaluation.test.mjs': {
    scope: 'Pure deterministic scoring of frozen synthetic retrieval intents; no external resources.',
    patterns: ``,
  },
  'king-retrieval-r1.test.mjs': {
    scope: 'Pure in-memory pagination and authorization fixtures; no external resources.',
    patterns: ``,
  },
  'king-evidence-append.test.mjs': {
    scope:
      'Reads the documented SQL from one repository file and runs it in an isolated in-memory PostgreSQL WASM database; no filesystem writes, network, subprocess or live King access.',
    patterns: ``,
  },
  'king-pickup-unknown-outcome.test.mjs': {
    scope:
      'Reads a checked-in function snapshot and runs it against an isolated in-memory PostgreSQL WASM database; no filesystem writes, network, subprocess or live King access.',
    patterns: ``,
  },
  'king-retrieval-postgres.test.mjs': {
    scope:
      'Creates an isolated in-memory PostgreSQL WASM database for scoped retrieval tests; no filesystem, network, subprocess or live King access.',
    patterns: ``,
  },
  'king-agent-client.test.mjs': {
    scope:
      'Pure adapter tests over injected transport callbacks and deterministic in-memory messages; the test performs no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'ci-draft-defer.test.mjs': {
    scope:
      'Runs the validate-dispatch step of ci.yml under bash. Its only file is the step output file, inside a unique OS temporary directory removed after each test; the step runs no git or network command for the events given.',
    patterns: `subprocess:spawnSync=2 filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=1`,
  },
  'ci-local-composite-failure.test.mjs': {
    scope:
      'Disposable repository trees under unique OS temporary directories, removed after each test; every file, directory and symbolic link is created inside such a tree (the links point at a second disposable tree, to prove an escape is refused); the inspector only reads them and never executes anything. The real workflow test only reads this repository ci.yml.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=3 filesystem-write:writeFileSync=1 filesystem-write:symlinkSync=3`,
  },
  'no-stray-backup-files.test.mjs': {
    scope: 'Lists tracked files with a read-only `git ls-files`; the test writes nothing.',
    patterns: `subprocess:execFileSync=1`,
  },
  'reconcile-report.test.mjs': {
    scope:
      'Pure functions and an in-memory command-line harness over an in-memory model of read-only git (an injected runner records every command), plus a real-git describe: each test makes one throwaway repository in a unique OS temporary directory, writes a few small files there, runs real git processes (init, add, commit, merge, checkout, revert, rev-parse with a fixed test identity and signing off, and the report itself, which only reads) with GIT_* variables removed from the child environment, and removes the directory afterward; nothing outside it, no network and no real repository is touched. The module under test also reads its own two source files to assert they import no database, network or write API.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 subprocess:spawnSync=2 filesystem-write:writeFileSync=1`,
  },
  'nightly-hardening-drain.test.mjs': {
    scope:
      'Runs the real heavy wrapper and keeper with one slot in a unique OS temporary directory per test, removed afterward. The extra caller and keeper processes are bounded fixtures; the caller and its guarded descendants use only the temporary marker and lock records. The busy-slot test keeps its own holder while closing the queued keeper pipe. The TERM-survivor test starts one detached, identity-titled leader with one member that ignores TERM, both bounded, and stops the member by PID. macOS and Linux only (skipped on win32).',
    patterns: `filesystem-write:mkdtemp=1 filesystem-write:rm=1 subprocess:spawn=4`,
  },
  'nightly-hardening.test.mjs': {
    scope:
      'One unique OS temporary directory per test, removed after each test; the module under test writes its receipts, run lock, break mutex and quarantine marker only under that directory (every call passes it as the receipt root and as cwd), and every command and wrapper is an injected fake, so nothing is spawned. Several tests also write fixture files there (a stale lock, a break mutex, a quarantine marker, a malformed receipt) through a dynamic import, which the scanner does not see, and three remove a break mutex or the quarantine marker the way an operator would after looking (the three extra rm calls).',
    patterns: `filesystem-write:mkdtemp=1 filesystem-write:rm=4`,
  },
  'report-unreachable-modules.test.mjs': {
    scope:
      'Spawns the read-only report command with node against this repository’s own tracked files; the command and the test write nothing.',
    patterns: `subprocess:spawnSync=1`,
  },
  'chrome-for-testing.test.mjs': {
    scope: 'Pure platform-to-download-path mapping; the test performs no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'chrome-pin-consistency.test.mjs': {
    scope:
      'Read-only: reads three workflow files under .github/workflows and compares their pinned Chrome version with the exported pin constant; no writes, subprocesses, network or database access.',
    patterns: ``,
  },
  'probe-console.test.mjs': {
    scope:
      'Pure browser lifecycle tests over injected Chromium, context, page, listener and output fakes; the test performs no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'probe-console.review-gaps.test.mjs': {
    scope:
      'Pure console-probe tests over injected Chromium, context, page and listener fakes; the test performs no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'agent-board-identity.test.mjs': {
    scope:
      'Pure identity-resolution tests over injected agent, environment and session values; the working directory is a path that does not exist, so no repository is read and no filesystem write, network or subprocess is performed by the test.',
    patterns: ``,
  },
  'agent-board.test.mjs': {
    scope: 'Temporary board directories and in-memory/test-owned databases; CLI children use the test board.',
    patterns: `database-open:DatabaseSync:write-capable=9 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=13 filesystem-write:mkdirSync=31 filesystem-write:writeFileSync=4 subprocess:execFileSync=10 filesystem-write:symlinkSync=1 subprocess:spawn=2`,
  },
  'agents-citations.test.mjs': {
    scope: 'Subprocess invocation is part of the citation/tooling contract; review its command and cwd.',
    patterns: `subprocess:execFileSync=1`,
  },
  'chat-search-zstd-ranking.test.mjs': {
    scope:
      'One per-test-run temporary directory under /tmp holding a placeholder rollout file, removed after the run; the reader tests run this Node as a child process standing in for zstd. Three POSIX-only tests each create a temporary directory under the OS temp directory holding one stand-in executable named zstd (or a non-executable one), put it alone on PATH through vi.stubEnv, and remove it after each test.',
    patterns: `filesystem-write:chmodSync=1 filesystem-write:mkdtempSync=2 filesystem-write:rmSync=2 filesystem-write:writeFileSync=2`,
  },
  'chat-search-symbol-terms.test.mjs': {
    scope:
      'In-memory SQLite fixtures for the Kilo, Codex and Copilot searches, plus one per-run temporary directory under /tmp (the rollout reader only opens files under the working directory, HOME or /tmp) holding three small rollout files, removed after the run; no process is spawned and no network is reached.',
    patterns: `database-open:DatabaseSync:write-capable=4 filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=1 filesystem-write:writeFileSync=3 filesystem-write:rmSync=1`,
  },
  'chat-search.test.mjs': {
    scope:
      'Search fixtures use per-test temporary directories and test-owned databases, including Codex rollout symlink guards.',
    patterns: `database-open:DatabaseSync:write-capable=8 filesystem-write:mkdtempSync=18 filesystem-write:mkdirSync=5 filesystem-write:rmSync=18 filesystem-write:symlinkSync=2 filesystem-write:writeFileSync=4`,
  },
  'chat-loose-end-scan.test.mjs': {
    scope:
      'Probes for Python 3.7+ and runs unittests against in-memory SQLite fixtures; PYTHONDONTWRITEBYTECODE prevents Python cache files in the checkout, and the Python suite has no filesystem writes.',
    patterns: `subprocess:spawnSync=2`,
  },
  'codex-family.test.mjs': {
    scope: 'Codex state databases, rollout fixtures, and cleanup are isolated to unique OS temporary directories.',
    patterns: `filesystem-write:mkdtempSync=1 database-open:DatabaseSync:write-capable=1 filesystem-write:writeFileSync=11 filesystem-write:appendFileSync=1 filesystem-write:rmSync=1 filesystem-write:mkdirSync=2 filesystem-write:symlinkSync=2`,
  },
  'dispose-worktree.test.mjs': {
    scope:
      'Filesystem fixtures are created under unique OS temporary directories and cleaned up; child Git is test-controlled.',
    patterns: `filesystem-write:mkdirSync=32 filesystem-write:mkdtempSync=5 filesystem-write:renameSync=2 filesystem-write:rmSync=5 filesystem-write:symlinkSync=2 filesystem-write:writeFileSync=20 subprocess:execFileSync=2 subprocess:spawnSync=5`,
  },
  'fleet-capacity.test.mjs': {
    scope:
      'One throwaway Git repository with worktrees under a unique OS temporary directory, removed in afterAll; the report under test only reads (Git is run with optional locks off) and the test proves the index is left untouched. Process listing is an injected stand-in. One test sets and restores GIT_INDEX_FILE in its own process to prove the report ignores it.',
    patterns: `subprocess:execFileSync=1 filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=5 filesystem-write:writeFileSync=1 filesystem-write:symlinkSync=2 filesystem-write:rmSync=3 filesystem-write:utimesSync=1 process-env-write:assignment:GIT_INDEX_FILE=2 process-env-write:delete:GIT_INDEX_FILE=1`,
  },
  'process-candidates.test.mjs': {
    scope:
      'Pure parsing and classification over in-memory process tables with injected ps, lsof and git stand-ins; one test runs the read-only `ps` once to prove the parser reads this machine’s real output. No filesystem writes and nothing is signalled.',
    patterns: `subprocess:spawnSync=1`,
  },
  'free-review-batch.test.mjs': {
    scope: 'Pure argument, classification and scheduling logic with an injected spawner and filesystem; no real I/O.',
    patterns: ``,
  },
  'ci-bisect.test.mjs': {
    scope:
      'Throwaway git repositories are created in unique OS temporary directories by the shared fixture and removed afterwards; spawned children are git, a `git` shim in its own temporary directory that rewrites the wording of real bisect output, and an import-quietness check of the script.',
    patterns: `filesystem-write:writeFileSync=5 filesystem-write:chmodSync=3 subprocess:spawnSync=4`,
  },
  'ci-evidence-h0.test.mjs': {
    scope:
      'Reads checked-in synthetic CI evidence fixtures and computes hashes in memory. No writes, subprocesses, network or database access.',
    patterns: '',
  },
  'ci-pinned-citation-range.test.mjs': {
    scope:
      'Throwaway git repositories are created and written only inside unique OS temporary directories that are removed afterwards; spawned children are git, the citation checker under test, and bash running the citation step of ci.yml with its working directory set to such a repository. The step runs through a link to the real scripts directory, created inside the fixture and removed (the link, not its target) after each run.',
    patterns: `filesystem-write:rmSync=2 filesystem-write:mkdtempSync=1 subprocess:execFileSync=3 filesystem-write:mkdirSync=1 filesystem-write:writeFileSync=1 subprocess:spawnSync=3 filesystem-write:symlinkSync=1`,
  },
  'check-ts-project-inventory.test.mjs': {
    scope:
      'Throwaway git repositories, TypeScript file lists and one workspace-package symlink are written only inside unique OS temporary directories that are removed afterwards (removing the link, not its target); spawned children are git and the helper script under test.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=3 subprocess:execFileSync=4 filesystem-write:mkdirSync=3 filesystem-write:writeFileSync=8 filesystem-write:symlinkSync=1 subprocess:spawnSync=2`,
  },
  'check-ts-project-inventory.review-gaps.test.mjs': {
    scope:
      'In-process tests of the inventory CLI over synthetic TypeScript file lists; each list is written as one small file inside a unique OS temporary directory that is removed afterwards; nothing is spawned and the repository is never read or written.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=1`,
  },
  'king-context.review-gaps.test.mjs': {
    scope:
      'Pure in-memory tests of the King compact-context formatter over invented, anonymised inbox rows; no filesystem, subprocess, environment, network or database access, and no King call.',
    patterns: '',
  },
  'test-staged.test.mjs': {
    scope:
      'One disposable git repository with a few one-line files is written only inside a unique OS temporary directory removed afterwards; spawned children are git with fixed arguments. The CLI under test is otherwise driven with an injected spawn, so no Vitest process starts.',
    patterns: `filesystem-write:rmSync=2 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=1 filesystem-write:renameSync=1 subprocess:spawnSync=3`,
  },
  'wsl-task-fleet.test.mjs': {
    scope:
      'Pure in-memory WSL mount, symlink and Git backlink fixtures; the filesystem interface is simulated and no real paths, processes or environment are accessed.',
    patterns: '',
  },
  'wsl-task-fleet-windows-host.test.mjs': {
    scope:
      'The same pure in-memory WSL fixtures as wsl-task-fleet.test.mjs, run with the host path module replaced by its Windows functions through a module mock; no real paths, processes or environment are accessed.',
    patterns: '',
  },
  'task-start.sanitiser-gaps.test.mjs': {
    scope:
      'Pure string tests of the failure-text sanitiser exported by task-start.mjs over invented strings and a fixed fake 40-hex id; no filesystem, subprocess, network or database access, and the environment is passed in as an empty object.',
    patterns: '',
  },
  'check-export-helper-preflight.test.mjs': {
    scope:
      'Disposable fixture repositories (a vitest.e2e.config.ts, one export helper test file and a node_modules link to the installed packages) are written only inside unique OS temporary directories that are removed afterwards, which removes the link and not its target; the child processes are the preflight command line under test and, through it, the installed Vitest.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=3 filesystem-write:symlinkSync=1 filesystem-write:writeFileSync=3 filesystem-write:mkdirSync=1 subprocess:spawnSync=1`,
  },
  'ci-bisect-hardening.test.mjs': {
    scope:
      'Throwaway git repositories (a shared fixture builds them in unique OS temporary directories, removed afterwards), a bisect wrapper script, counter files and a symlinked or junctioned directory are created only inside unique OS temporary directories that the test removes. The file writes into those repositories are fixture commits, a tracked-file edit, untracked files such as a note in the runner state directory or a file a bisected commit would overwrite, entries in the repository exclude file, the recorded bisect log (rewritten to tamper with it or to look like an older runner wrote it) and a stale Git index lock that the test removes itself. The index-flag cases edit a tracked file in a fixture repository behind assume-unchanged or skip-worktree (set there by the test or by its bisected snippet), add and remove a fixture directory, turn on sparse checkout and set core.ignorestat in that repository only. The tests also create a directory beside the state directory and a link to a second temporary directory to check that the runner refuses to write through links. Spawned children are the bisect CLI and the safety guard with fixed arguments, and bash running a temporary wrapper inside a throwaway repository; the bisected test scripts are shell snippets that run only in those repositories or write to counter files in a temporary directory.',
    patterns: `filesystem-write:writeFileSync=22 filesystem-write:chmodSync=1 filesystem-write:rmSync=3 filesystem-write:symlinkSync=4 filesystem-write:mkdirSync=2 subprocess:spawnSync=6`,
  },
  'ci-issue-detect.test.mjs': {
    scope:
      'Report, source-dependency, failed-link and shadow workflow fixtures are confined to unique temporary directories cleaned by afterEach or test finally. Bash runs the bisect predicate (with commands that only print, exit or signal their own shell) and the extracted shadow step with a temporary Node stub. Other Node children check quiet import and fixed --help output. The dependency cases write and remove package-lock.json inside the same temporary repository.',
    patterns: `filesystem-write:mkdirSync=9 filesystem-write:rmSync=1 filesystem-write:writeFileSync=7 filesystem-write:symlinkSync=1 subprocess:spawnSync=6`,
  },
  'ci-issue-detect.session-budget.test.mjs': {
    scope:
      'Throwaway git repositories, report directories and disposable bisect clones are written only inside unique OS temporary directories removed afterwards, including clones the code under test deliberately keeps. One case copies the detector scripts into its throwaway repository and runs the command line there, so its reports stay in that directory. Spawned children are git, bash running shell snippets that only read the throwaway repository or sleep, and that copied command line.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:copyFileSync=1 subprocess:spawnSync=1`,
  },
  'ci-issue-detect.report-pair.open-defect.test.mjs': {
    scope:
      'Writes and removes report files only inside one unique temporary directory per case (fixtures/ci-temp-repo.mjs makeTempDir), removed in afterEach; no subprocess, network or repository writes.',
    patterns: `filesystem-write:rmSync=2 filesystem-write:writeFileSync=6`,
  },
  'ci-issue-detect.commit-metadata.review1053.test.mjs': {
    scope:
      'Writes only through the shared fixtures/ci-temp-repo.mjs helper, which builds one throwaway five-commit repository in a unique OS temporary directory and removes it; the bounded-metadata cases inject a stub for the one rev-list call and the history cases are pure stubs. No direct filesystem write, hook, network or database access in this file.',
    patterns: '',
  },
  'ci-issue-detect.getCommitRange-readonly.review1053.test.mjs': {
    scope:
      'Writes only through the shared fixtures/ci-temp-repo.mjs helper (one throwaway repository in a unique OS temporary directory, removed in afterAll); this file itself only reads and hashes the files of that directory and calls the read-only range and history helpers. No direct filesystem write, hook, network or database access.',
    patterns: '',
  },
  'ci-reconcile-window-coverage.test.mjs': {
    scope:
      'Pure window-coverage reducer and fixture-parser tests over in-memory attempt, report and receipt fixtures and a fixed-seed generator; no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'ci-reconcile-window-coverage.open-defect.test.mjs': {
    scope:
      'Pure window-coverage reducer tripwire that temporarily replaces String.prototype.localeCompare and restores it in finally; no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'ci-reconcile-receipt-adapter.test.mjs': {
    scope:
      'Drives the reconciliation CLI against an in-memory GitHub with injected git and gh runners. Reports, the fake downloads and one symlink are written only inside unique OS temporary directories removed afterwards, plus one read of the committed workflow file; no subprocess, network or database access.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=3 filesystem-write:symlinkSync=1 filesystem-write:rmSync=1`,
  },
  'ci-reconcile.test.mjs': {
    scope:
      'Pure reconciliation and Markdown rendering fixtures with injected API and ancestry functions; no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'ci-ledger-shadow.test.mjs': {
    scope:
      'Planner calls use in-memory observations and a read-only committed fixture. The CLI binding test writes one report in a unique OS temporary directory removed in finally. No network or subprocess operations.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=1 filesystem-write:rmSync=1`,
  },
  'ci-post-merge-receipt.test.mjs': {
    scope:
      'Pure planner calls over in-memory run/job observations and one committed, read-only contract fixture; no filesystem writes, network or subprocesses.',
    patterns: ``,
  },
  'ci-prompts.test.mjs': {
    scope: 'Spawned children only import the script and run its CLI with fixed arguments; nothing is written.',
    patterns: `subprocess:spawnSync=2`,
  },
  'entrypoint.test.mjs': {
    scope:
      'A symlink to the real scripts directory is created in a unique temporary directory and removed afterwards; the spawned script is quiet-command.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:symlinkSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=1 subprocess:spawnSync=1`,
  },
  'dispose-worktree-salvage-bytes.test.mjs': {
    scope:
      'The Git fixture is a unique temporary repository that is removed afterwards; Git is run with an explicit cwd.',
    patterns: `subprocess:execFileSync=1 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=4 filesystem-write:rmSync=1`,
  },
  'delivery-checkpoint-docs.test.mjs': {
    scope: 'Read-only document checks; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'docs-index.test.mjs': {
    scope: 'Subprocess invocation is part of the docs-index contract; review its command and cwd.',
    patterns: `subprocess:execFileSync=1`,
  },
  'e2e-memory-cap.test.mjs': {
    scope:
      'Linux systemd-run probes and bounded child processes use unique temporary fixtures and clean up their own services.',
    patterns: `subprocess:spawnSync=6 filesystem-write:mkdtempSync=3 filesystem-write:rmSync=3 subprocess:spawn=2`,
  },
  'e2e-memory-cap.fake-linux.test.mjs': {
    scope:
      'Runs the real supervisor, worker and verifier against fake systemd commands and a synthetic /proc and cgroup tree; every file lives in a world directory under the temp directory that is removed after each case, and every process is started inside it.',
    patterns: `filesystem-write:mkdirSync=8 filesystem-write:writeFileSync=8 filesystem-write:mkdtempSync=4 subprocess:spawn=2 subprocess:spawnSync=4 filesystem-write:symlinkSync=2 filesystem-write:copyFileSync=2 filesystem-write:rmSync=1`,
  },
  'e2e-memory-cap.open-defect.test.mjs': {
    scope:
      'Expected-failure tripwires; all processes and files come from the shared fake-Linux fixture, which removes them.',
    patterns: ``,
  },
  'e2e-memory-platforms.test.mjs': {
    scope: 'Spawns a Node process with synthetic platform settings to inspect the memory configuration; no writes.',
    patterns: `subprocess:spawnSync=1`,
  },
  'e2e-memory-receipt.test.mjs': {
    scope:
      'Runs the supervisor on its uncapped route inside unique temporary directories and removes them; no other writes.',
    patterns: `subprocess:spawnSync=1 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=1`,
  },
  'e2e-memory-receipt-failure.test.mjs': {
    scope:
      'Runs the real supervisor in the shared fake-Linux world, which is removed after each case; every write, the fake compiler included, is inside that world.',
    patterns: `filesystem-write:mkdirSync=3 filesystem-write:writeFileSync=3 filesystem-write:renameSync=1 filesystem-write:chmodSync=1`,
  },
  'e2e-memory-routes.test.mjs': {
    scope: 'Pure mocked memory-guard and read-only workflow routing assertions; no writes or subprocesses.',
    patterns: ``,
  },
  'install-e2e-browser.test.mjs': {
    scope:
      'Creates synthetic browser installs and lock files in unique OS temporary directories, using local fake download children and cleanup.',
    patterns: `filesystem-write:mkdtemp=1 subprocess:spawn=1 filesystem-write:rm=2 filesystem-write:writeFile=15 filesystem-write:mkdir=5`,
  },
  'windows-job-supervisor.test.mjs': {
    scope: 'Runs the native Windows supervisor checks in a bounded child process, with no direct writes by this test.',
    patterns: `subprocess:spawnSync=1`,
  },
  'e2e-clean.test.mjs': {
    scope:
      'Every checkout, link target and lock directory is inside a unique OS temporary directory; the cleanup command runs from a copy there, so the real test-results is never its root.',
    patterns: `filesystem-write:rmSync=6 filesystem-write:mkdirSync=2 filesystem-write:writeFileSync=1 filesystem-write:mkdtempSync=1 filesystem-write:cpSync=2 filesystem-write:symlinkSync=6 filesystem-write:renameSync=3 subprocess:spawnSync=1`,
  },
  'e2e-run-grace.test.mjs': {
    scope:
      'Fake Playwright and wrapper scripts live in a unique temporary directory; the spawned runner is always killed in cleanup.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=2 subprocess:spawn=1 filesystem-write:rmSync=1`,
  },
  'e2e-run-receipt.test.mjs': {
    scope:
      'The run record is written into a unique OS temporary directory that is removed after each test; the runner, lock and port are injected, so no process, browser or queue is started.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1`,
  },
  'e2e-run.test.mjs': {
    scope:
      'Board, run-record, and filesystem fixtures are temporary; the live run record and sentinel are read-only tripwires.',
    patterns: `filesystem-write:mkdtempSync=4 filesystem-write:rmSync=4 filesystem-write:writeFileSync=3 subprocess:spawn=2 subprocess:spawnSync=3`,
  },
  'e2e-rerun-completeness.test.mjs': {
    scope:
      'Creates and removes unique OS temporary directories containing synthetic E2E reports and provenance. The CLI subprocess reads only those fixtures and the repository collector.',
    patterns:
      'filesystem-write:mkdir=5 filesystem-write:writeFile=7 filesystem-write:mkdtemp=1 filesystem-write:rm=2 filesystem-write:rename=2',
  },
  'e2e-skip-baseline.test.mjs': {
    scope: 'Baseline, report, provenance, inventory and validator-copy fixtures use unique OS temporary directories.',
    patterns: `filesystem-write:mkdtemp=5 filesystem-write:mkdir=10 filesystem-write:writeFile=12 filesystem-write:rm=6 filesystem-write:copyFile=2`,
  },
  'e2e-report-outcome.test.mjs': {
    scope:
      'Pure outcome-consistency helper driven by in-memory reports; the only filesystem access is a read of the committed e2e-skip-baseline-ci-reports.json fixture. No writes, subprocesses, network or database access.',
    patterns: '',
  },
  'filter-gpu-surface.test.mjs': {
    scope:
      'Pure ls-tree parsing, selection, digest and diff tests over hand-written tree text; git is a fake function. Read-only over the checkout: one test stats every surface pattern, and the import-closure tests readdir src/filters and read (readFileSync) the source files they parse; nothing is written or run.',
    patterns: ``,
  },
  'filter-gpu-surface.review.test.mjs': {
    scope:
      'Pure tests of the surface selection, parsing and framing over in-memory tree text plus read-only reads of the checkout source files for the import-closure and pinned-list checks. No writes, subprocesses, network or browser.',
    patterns: '',
  },
  'filter-gpu-surface.git.review.test.mjs': {
    scope:
      'Builds disposable git repositories under the OS temporary directory (mkdtemp, mkdir, file writes, one git child process per call) to read the surface digest back through readTreeEntries; removes them afterwards. Touches nothing else, no network or browser.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=3 filesystem-write:rmSync=1 filesystem-write:writeFileSync=3 subprocess:execFileSync=1`,
  },
  'filter-qualification-run.test.mjs': {
    scope:
      'Pure decision tests of the qualification check and receipt assembly over in-memory trees, receipts and Playwright reports; no filesystem, git, browser or network.',
    patterns: ``,
  },
  'filter-qualification-run.cap.review.test.mjs': {
    scope:
      'Pure in-memory tests of the qualification receipt-file cap and the surface helpers (byte-order sort, mode-only change, SHA-256 object ids) over invented trees and path lists; no filesystem, git, browser or network.',
    patterns: '',
  },
  'filter-qualification-ci-isolation.test.mjs': {
    scope:
      'Reads the workflow files under .github/workflows to prove none names the local-only filter qualification or stress commands; no writes or subprocesses.',
    patterns: ``,
  },
  'find-session-id.test.mjs': {
    scope:
      'Database and file fixtures live under unique OS temporary directories. The command tests run the script under test as a child process, once per case, with KILO_DB pointing at a disposable database in that directory; the environment is passed to the child only, the script opens the database read-only, and nothing is written outside the temporary directory.',
    patterns: `database-open:DatabaseSync:write-capable=2 filesystem-write:mkdtempSync=21 filesystem-write:rmSync=21 subprocess:spawnSync=1`,
  },
  'free-chat-search-agent.test.mjs': {
    scope: 'Subprocess invocation is part of the agent-runner contract; review its command and cwd.',
    patterns: `filesystem-write:mkdir=4 filesystem-write:mkdtemp=3 filesystem-write:rm=3 filesystem-write:writeFile=6 subprocess:spawnSync=9`,
  },
  'free-chat-search.test.mjs': {
    scope: 'Search database fixtures use unique OS temporary directories and are removed after the test.',
    patterns: `filesystem-write:mkdtemp=6 filesystem-write:writeFile=6 filesystem-write:rm=6`,
  },
  'free-model-kilo.test.mjs': {
    scope: 'Mock CLI and configuration fixtures use temporary directories.',
    patterns: `filesystem-write:link=1 filesystem-write:mkdir=26 filesystem-write:mkdtemp=40 filesystem-write:rm=40 filesystem-write:symlink=11 filesystem-write:writeFile=12 subprocess:spawnSync=1`,
  },
  'free-model-pool-external.test.mjs': {
    scope: 'External-provider fixtures use unique OS temporary directories.',
    patterns: `filesystem-write:mkdtemp=12 filesystem-write:rm=12 filesystem-write:writeFile=1`,
  },
  'free-model-pool.test.mjs': {
    scope:
      'Model/provider fixtures use unique OS temporary directories. OpenCode environment overrides and Windows PATH changes are restored in finally blocks. Subprocesses cover the local CLI, owned local child processes for signal cleanup, and Windows taskkill of a test-owned child.',
    patterns: `filesystem-write:link=4 filesystem-write:mkdir=21 filesystem-write:mkdtemp=49 filesystem-write:rm=49 filesystem-write:symlinkSync=13 filesystem-write:writeFile=20 process-env-write:assignment:<computed>=2 process-env-write:assignment:PATH=2 process-env-write:delete:<computed>=1 process-env-write:delete:PATH=1 subprocess:spawn=1 subprocess:spawnSync=2`,
  },
  'free-model-nemotron-cooldown.test.mjs': {
    scope: 'Cooldown fixtures use one unique OS temporary directory, removed in a finally block.',
    patterns: `filesystem-write:mkdtemp=1 filesystem-write:rm=1`,
  },
  'free-model-quarantine.test.mjs': {
    scope: 'Quarantine fixtures use unique OS temporary directories.',
    patterns: `filesystem-write:mkdtemp=12 filesystem-write:rm=12`,
  },
  'free-model-sweep.test.mjs': {
    scope: 'Sweep and quarantine fixtures use unique OS temporary directories.',
    patterns: `filesystem-write:mkdtemp=3 filesystem-write:writeFile=2 filesystem-write:rm=3`,
  },
  'free-research.test.mjs': {
    scope: 'Research output fixtures use unique OS temporary directories.',
    patterns: `filesystem-write:mkdtemp=4 filesystem-write:rm=4 filesystem-write:writeFile=10`,
  },
  'free-web-research.test.mjs': {
    scope: 'Research output fixtures use a unique OS temporary directory.',
    patterns: `filesystem-write:mkdtemp=1 filesystem-write:rm=1`,
  },
  'gated-command.test.mjs': {
    scope:
      'A short Vitest version subprocess runs through gated-command using the test runner PATH; it does not write shared state.',
    patterns: `subprocess:spawnSync=1`,
  },
  'git-operation-marker-status.test.mjs': {
    scope:
      'Marker probe cases run against an injected fake filesystem, plus disposable git repositories created only under unique OS temporary directories and removed after each test; git runs there with global and system config disabled and inherited GIT_* variables dropped; the one unlinkSync deletes MERGE_HEAD inside a fixture repository git directory to leave a lone AUTO_MERGE; two permission controls chmod that fixture git directory (modes 0400 and 0100) and a finally block restores it to 0700 before cleanup, and they return early when running as root or on win32; the probe under test only reads.',
    patterns: `filesystem-write:rmSync=1 subprocess:execFileSync=1 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=3 filesystem-write:unlinkSync=1 filesystem-write:chmodSync=2`,
  },
  'handoff-import-wiring.test.mjs': {
    scope: 'Import-wiring fixtures use unique OS temporary directories.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=16 filesystem-write:mkdirSync=2`,
  },
  'main-worktree-guard.test.mjs': {
    scope:
      'Git and hook fixtures use temporary repositories; review child cwd and any environment passed to subprocesses.',
    patterns: `filesystem-write:mkdtempSync=15 filesystem-write:mkdirSync=6 filesystem-write:rmSync=19 filesystem-write:writeFileSync=39 subprocess:execFileSync=1 subprocess:spawnSync=50`,
  },
  'main-worktree-guard-recipe.test.mjs': {
    scope:
      "Each case creates disposable Git repositories and a linked worktree under a unique OS temporary directory, points TMPDIR at that directory so the recipe's unique patch directory lands there, runs the guard's printed recipe through bash and Git only inside those fixtures with every GIT_ variable removed from the environment, and removes the directory in finally; the refusal text is produced from a working directory that is not a repository, so no real checkout, index, ref, network or database is read or touched.",
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=6 filesystem-write:rmSync=6 filesystem-write:writeFileSync=12 subprocess:spawnSync=2`,
  },

  'agent-commit-profile.test.mjs': {
    scope:
      'Each case creates and removes a disposable Git repository and linked task worktree under a unique OS temporary directory, copies scripts and hooks there, and runs real Git commits, merges and ref updates only in that fixture. Its node_modules link points to installed dependencies for module resolution; no production refs, network or database are touched. The trailer cases write a one-file stand-in for git (a disposable shell script that emulates a Git which joins a trailer to an unterminated line, and hands everything else to the real git) and a message file beside the fixture, in the same unique temporary directory, and put it in front of PATH for one in-process call.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:cpSync=2 filesystem-write:mkdirSync=4 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:symlinkSync=1 filesystem-write:writeFileSync=13 subprocess:spawnSync=3`,
  },
  'merge-release.test.mjs': {
    scope: 'Git and filesystem fixtures use a unique temporary repository.',
    patterns: `filesystem-write:mkdirSync=5 filesystem-write:mkdtempSync=1 filesystem-write:renameSync=2 filesystem-write:rmSync=1 filesystem-write:writeFileSync=24 subprocess:execFileSync=5 subprocess:spawnSync=8`,
  },
  'install-no-hooks.test.mjs': {
    scope:
      'Fixture repositories, bare remotes and an empty global Git config live under unique OS temporary directories and are removed afterwards; child npm and Git run only inside them and no real remote is configured.',
    patterns: `filesystem-write:chmodSync=3 filesystem-write:copyFileSync=1 filesystem-write:mkdirSync=6 filesystem-write:mkdtempSync=3 filesystem-write:renameSync=1 filesystem-write:rmSync=3 filesystem-write:symlinkSync=3 filesystem-write:writeFileSync=12 subprocess:spawnSync=1`,
  },
  'merge-takeover-guard-install.test.mjs': {
    scope: 'Subprocess invocation is part of the installer contract; review its command and cwd.',
    patterns: `subprocess:execFileSync=1`,
  },
  'merge-takeover-guard.test.mjs': {
    scope:
      'Git/hook fixtures use temporary repositories; process environment changes are restored and PATH changes are explicit.',
    patterns: `filesystem-write:chmodSync=29 filesystem-write:copyFileSync=2 filesystem-write:mkdirSync=23 filesystem-write:mkdtempSync=2 filesystem-write:rmSync=7 filesystem-write:writeFileSync=58 process-env-write:assignment:GIT_REFLOG_ACTION=12 process-env-write:assignment:KILO_EXPECTED_BRANCH=3 process-env-write:assignment:KILO_EXPECTED_CHAT_ID=3 process-env-write:assignment:KILO_EXPECTED_INCOMING_SHA=3 process-env-write:assignment:KILO_EXPECTED_MAIN_SHA=3 process-env-write:assignment:KILO_EXPECTED_TREE_SHA=3 process-env-write:assignment:PATH=16 process-env-write:assignment:REAL_GIT_PATH=16 process-env-write:delete:GIT_REFLOG_ACTION=1 process-env-write:delete:KILO_EXPECTED_BRANCH=3 process-env-write:delete:KILO_EXPECTED_CHAT_ID=3 process-env-write:delete:KILO_EXPECTED_INCOMING_SHA=3 process-env-write:delete:KILO_EXPECTED_MAIN_SHA=3 process-env-write:delete:KILO_EXPECTED_TREE_SHA=3 process-env-write:delete:PATH=8 process-env-write:delete:REAL_GIT_PATH=8 subprocess:execFileSync=17 subprocess:spawnSync=5`,
  },
  'fenced-landing.test.mjs': {
    scope:
      'The real Git boundary is exercised in a unique OS temporary repository removed in finally; Git runs with that directory as cwd and no remote is configured.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=2 subprocess:execFileSync=1`,
  },
  'landing-blocker-report.test.mjs': {
    scope:
      'Blocker receipts are written only under unique OS temporary directories removed after each test; no repository or network is accessed.',
    patterns: `filesystem-write:mkdtempSync=3 filesystem-write:rmSync=1 filesystem-write:writeFileSync=1`,
  },
  'supervised-test.test.mjs': {
    scope:
      'Supervision tests launch bounded local Node fixtures and a read-only ps check; the temporary PID directory is removed in finally.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 subprocess:spawnSync=1`,
  },
  'landing-attempt-fence.test.mjs': {
    scope:
      'The real-landing-boundary cases build disposable Git repositories under a unique OS temporary directory that is removed after each test; the only child process is git, run with that directory as its cwd, including independent local clones and a fixture-only missing parent, and no real repository, hosted remote or board is touched (skipped on Windows).',
    patterns: `filesystem-write:mkdtempSync=2 filesystem-write:rmSync=2 filesystem-write:writeFileSync=4 subprocess:execFileSync=1`,
  },
  'mutation-fixture.test.mjs': {
    scope:
      'Disposable source, sentinel and fixture repositories are created under unique OS temporary directories (recorded and removed afterwards); spawned children are git and this Node run only inside them, the sentinel standing for the real checkout is proved byte-identical, and process environment changes are restored (skipped on Windows).',
    patterns: `filesystem-write:linkSync=1 filesystem-write:mkdirSync=8 filesystem-write:mkdtempSync=2 filesystem-write:renameSync=1 filesystem-write:rmSync=2 filesystem-write:symlinkSync=3 filesystem-write:writeFileSync=11 process-env-write:Object.assign:<object>=1 process-env-write:delete:<computed>=1 subprocess:spawnSync=7`,
  },
  'king-card-size.test.mjs': {
    scope:
      'Runs the king-context CLI in child processes with JSON passed via stdin and small fixtures written to unique temp directories under os.tmpdir() and removed afterwards; no repository writes, network or database access.',
    patterns: `subprocess:spawnSync=3 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=5 filesystem-write:rmSync=1`,
  },
  'king-doc-section.test.mjs': {
    scope:
      'Creates and removes unique temp directories under os.tmpdir() holding small Markdown fixtures and symlinks used to prove path containment; no repository writes, network or database access.',
    patterns: `filesystem-write:mkdtempSync=3 filesystem-write:mkdirSync=1 filesystem-write:writeFileSync=4 filesystem-write:rmSync=3 filesystem-write:symlinkSync=2`,
  },
  'king-pr-handoff.test.mjs': {
    scope:
      'Pure in-memory PR handoff planner, mock King rows and CLI reader/writers; no filesystem writes, subprocesses, network or database access.',
    patterns: '',
  },
  'king-pr-handoff.open-defect.test.mjs': {
    scope:
      'Pure in-memory PR handoff planner driven with synthetic cards and pull requests, one expected-failure test per open defect; no filesystem writes, subprocesses, network or database access.',
    patterns: '',
  },
  'king-pr-handoff.review.test.mjs': {
    scope:
      'Pure in-memory PR handoff planner, a test-local SQL tokenizer and interpreter of the printed statements, and CLI reader/writers; the only file access is a read of the planner and CLI sources as text. No filesystem writes, subprocesses, network or database access.',
    patterns: '',
  },
  'king-pr-intake.test.mjs': {
    scope:
      'Pure in-memory PR snapshot, injected reconciliation runner and CLI reader/writers; no filesystem writes, subprocesses, network or database access.',
    patterns: '',
  },
  'king-pickup-report.test.mjs': {
    scope:
      'Pure analysis tests over in-memory snapshot objects, plus one case that runs the king-context CLI in a child process with JSON fed on stdin; no filesystem writes, network or database access.',
    patterns: `subprocess:spawnSync=1`,
  },
  'king-message-contract.test.mjs': {
    scope:
      'Pure validator tests over in-memory King message request objects; no filesystem, subprocess, network or database access.',
    patterns: '',
  },
  'closure-trial.test.mjs': {
    scope:
      'Pure closure-trial evaluator tests over in-memory receipt objects; no filesystem, subprocess, network or database access.',
    patterns: '',
  },
  'delivery-receipt-inventory.test.mjs': {
    scope: 'Calls the receipt CLI with injected in-memory ports; no filesystem writes, subprocess or network access.',
    patterns: '',
  },
  'delivery-receipt.test.mjs': {
    scope:
      'Unit tests drive the receipt builder and CLI through injected spawn, git and gh fakes (vi.fn); no filesystem, subprocess, network or database access.',
    patterns: '',
  },
  'mirror-e2e.test.mjs': {
    scope: 'Mirror and git fixtures use temporary repositories and directories.',
    patterns: `filesystem-write:mkdirSync=4 filesystem-write:mkdtempSync=3 filesystem-write:rmSync=12 filesystem-write:writeFileSync=8 subprocess:spawnSync=3`,
  },
  'hook-dispatcher.test.mjs': {
    scope:
      'The dispatcher and a stand-in tracked hook are written into a unique temporary repository that is removed afterwards.',
    patterns: `subprocess:spawnSync=2 filesystem-write:writeFileSync=2 filesystem-write:chmodSync=2 filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=1 filesystem-write:rmSync=2`,
  },
  'install-hook.test.mjs': {
    scope: 'Hook files live in a unique temporary directory that is removed afterwards; the spawned reader only reads.',
    scopeExtension:
      'The fixture also contains decoy victims, planted symbolic and hard links, and throwaway repositories with their own installer copy and no inherited Git environment.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 subprocess:spawn=1 subprocess:spawnSync=1`,
    patternExtension: `filesystem-write:symlinkSync=6 filesystem-write:writeFileSync=5 filesystem-write:mkdirSync=5 filesystem-write:chmodSync=2 filesystem-write:linkSync=1 filesystem-write:cpSync=1`,
  },
  'orphan-branches.test.mjs': {
    scope:
      'Git fixtures use unique temporary repositories for merge conflicts, renames, ambiguous refs and read-only reporting; all writes and Git commands stay inside those fixtures.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=5 filesystem-write:rmSync=12 filesystem-write:writeFileSync=12 subprocess:execFileSync=18`,
  },
  'orphan-branches.review-gaps.test.mjs': {
    scope:
      'Pure orphan-scan tests over an injected git runner and a frozen clock; the test performs no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'ownership-orchestration.test.mjs': {
    scope:
      'Archive, owner, abandonment, self-disposal, and pruning fixtures use unique temporary Git repositories; injected unknown process scans fail closed and child Git/disposer commands stay inside those fixtures.',
    patterns: `filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:utimesSync=2 filesystem-write:writeFileSync=8 subprocess:execFileSync=3 subprocess:spawnSync=1`,
  },
  'path-identity.test.mjs': {
    scope:
      'Git path identity is read from the current checkout; directory and symlink fixtures are created under unique OS temporary directories and removed after each test.',
    patterns: `filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 filesystem-write:rmSync=1 filesystem-write:mkdirSync=3 filesystem-write:writeFileSync=1 filesystem-write:symlinkSync=3`,
  },
  'pin-playwright-browser-config.test.mjs': {
    scope:
      'The apply/restore regression uses an isolated OS temporary directory and runs the helper as a child process; its config and symlink-target fixtures are confined to that directory.',
    patterns: `filesystem-write:mkdtempSync=2 filesystem-write:mkdirSync=1 filesystem-write:writeFileSync=4 subprocess:spawnSync=3 filesystem-write:rmSync=3 filesystem-write:symlinkSync=1`,
  },
  'process-identity.test.mjs': {
    scope:
      'Linux procfs and platform command fixtures are mocked except for the current-process identity smoke test, which uses read-only procfs or one bounded ps/PowerShell query; no files or databases are written.',
    patterns: '',
  },
  'ci-evidence-admission.test.mjs': {
    scope:
      'Creates unique OS temporary directories for the controller journal and removes them after each test; provider calls are injected and no repository, network or database is touched.',
    patterns: 'filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1',
  },
  'ci-evidence-validator.test.mjs': {
    scope:
      'Validates synthetic in-memory evidence packets and worker responses without filesystem, subprocess, network or database access.',
    patterns: '',
  },
  'ci-evidence-collector.test.mjs': {
    scope:
      'Collector/model tests use synthetic in-memory reports and injected provider/journal adapters; one helper creates unique OS temporary directories under the real path of the system temp root for the durable-journal, replay, and CLI path regression files, and afterEach removes those directories. The CLI regression invokes one isolated bounded parser child, and the non-Windows special-file regression creates a FIFO only inside its temporary artifact root; no repository, network or database is touched.',
    patterns: `filesystem-write:mkdtemp=1 filesystem-write:mkdir=3 filesystem-write:rm=1 filesystem-write:writeFile=17 filesystem-write:symlink=2 subprocess:execFileSync=1`,
  },
  'ci-brief.test.mjs': {
    scope:
      'The gh client is an injected fake that serves fixture JSON and log text; nothing touches the network, the filesystem or a subprocess. Output is captured by stubbing the stdout and stderr writers inside one test.',
    patterns: '',
  },
  'ci-failure-evidence.test.mjs': {
    scope:
      'Pure parsing of inline CI log strings with synthetic credentials; no filesystem, network or subprocess operations.',
    patterns: '',
  },
  'ci-failure-comparison.test.mjs': {
    scope: 'Pure comparison of in-memory failure records; no filesystem, network or subprocess operations.',
    patterns: '',
  },
  'ci-regression-boundary.test.mjs': {
    scope:
      'Pure derivation over in-memory observations, plus a merge history of empty commits in a unique OS temporary Git repository removed after each test. Git runs only there, with every inherited GIT_ variable removed; no checkout, network or project ref is touched.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 subprocess:execFileSync=1`,
  },
  'e2e-spec-headless-policy.test.mjs': {
    scope:
      'Pure parsing of inline spec source strings; the corpus control only reads the repository e2e spec files and writes nothing, spawns nothing and touches no browser, network or environment.',
    patterns: '',
  },
  'evidence-redaction.test.mjs': {
    scope:
      'Pure string transformations over fixed credential examples; no filesystem, network or subprocess operations.',
    patterns: '',
  },
  'ci-push-guard.test.mjs': {
    scope:
      'Workflow-run reads go to an injected fake GitHub transport; nothing touches the network or the filesystem. One test spawns the guard CLI with a missing argument to prove the usage error; it exits before any network call and writes nothing.',
    patterns: `subprocess:spawnSync=1`,
  },
  'owned-lock.test.mjs': {
    scope:
      'One unique OS temporary directory per test holds every lock file the cases create, removed after each test; process liveness is injected and the only signal sent is the harmless existence probe (signal 0) to this process.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=5`,
  },
  'publication-guard.test.mjs': {
    scope:
      'Disposable bare origin and mirror repositories, a work clone and push counters live under one unique OS temporary directory removed after each test; git runs with the global and system config disabled, the CI reader is injected, lock files are written inside that clone’s .git, and no real remote or network is reachable.',
    patterns: `filesystem-write:chmodSync=1 filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=11 filesystem-write:writeFileSync=6 subprocess:execFileSync=2`,
  },
  'suite-exclusion.test.mjs': {
    scope:
      'Runs the real ph-heavy entrypoint and a refused bare vitest against a lock directory inside one unique OS temporary directory (PH_LOCK_DIR) removed after each test; probe commands append to files in that directory; the refused vitest runs exit before any test starts; parent lookups also invoke read-only ps or PowerShell queries through the helper, including in a native Windows child; the repository is only read.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=1 subprocess:spawn=1 subprocess:spawnSync=3`,
  },
  'ph-heavy-protection.test.mjs': {
    scope:
      'Runs the real ph-heavy entrypoint against a lock directory inside one unique OS temporary directory (PH_LOCK_DIR) removed after each test, with a counter file as the guarded command; the slot holder child is killed in afterEach, one case runs a second ph-heavy nested in the first over the same lock directory, and the hook cases run .husky/pre-push with stub node and npm binaries placed in that directory.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=5 subprocess:spawn=1 subprocess:spawnSync=3`,
  },
  'ph-lock-fairness.test.mjs': {
    scope:
      'FIFO ticket-queue tests run entirely inside unique OS temporary directories (PH_LOCK_DIR, never a real clone or machine lock directory), removed after each test; the helper processes they spawn only take, hold or queue for locks and create tickets under those directories, and are killed by handle in afterEach (a SIGSTOPped helper is resumed or killed by its recorded pid). Tests also damage, back-date and re-create ticket files inside those directories to exercise unreadable, stale and racing tickets.',
    patterns: `filesystem-write:chmodSync=5 filesystem-write:mkdirSync=5 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=5 filesystem-write:utimesSync=3 filesystem-write:writeFileSync=13 subprocess:spawn=1`,
  },
  'ph-lock-fairness-gaps.test.mjs': {
    scope:
      'Pure and in-process tests of the ticket queue (scripts/lib/ph-lock/queue.mjs) with injected clocks and fake timers; every directory is made inside one unique OS temporary directory (PH_LOCK_DIR, never a real clone or machine lock directory) and removed after the test; chmod is applied only to directories inside it; the process-kill and pid-reuse cases use spies, never a real signal to another process.',
    patterns: `filesystem-write:chmodSync=5 filesystem-write:mkdirSync=4 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=4 filesystem-write:writeFileSync=7`,
  },
  'ph-lock-fairness-faults.test.mjs': {
    scope:
      'Runs short child node processes that patch fs (link, readdir, read faults) against a ticket directory inside one unique OS temporary directory (PH_LOCK_DIR, never a real lock directory), removed after each test; the children only create, read and remove tickets there and exit.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 subprocess:spawnSync=1`,
  },
  'ph-lock-fairness-machine.test.mjs': {
    scope:
      'Two-root (clone plus machine) ticket-queue tests and the real ph-heavy wait line run against lock directories inside one unique OS temporary directory (PH_LOCK_DIR and PH_MACHINE_LOCK_DIR, never the real machine lock root), removed after each test; the helper processes only take, hold or queue for locks and create tickets there, and are killed in afterEach.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 subprocess:spawn=2 subprocess:spawnSync=1`,
  },
  'ph-lock-machine-scope.test.mjs': {
    scope:
      'Exercises the machine-wide lock root resolution and the clone scope against directories made inside unique OS temporary directories (PH_MACHINE_LOCK_DIR, never the real machine lock root), each removed after the test; git init is run only inside those temporary directories, symlinks and permission changes are made only on paths inside them, and the child processes it spawns hold or wait for locks under those directories.',
    patterns: `filesystem-write:chmodSync=3 filesystem-write:mkdirSync=4 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=2 filesystem-write:symlinkSync=1 filesystem-write:writeFileSync=4 subprocess:spawn=5 subprocess:spawnSync=1`,
  },
  'dispatch-snapshot-delta.test.mjs': {
    scope:
      'Pure functions over in-memory dispatch snapshots built inside each test; nothing touches the filesystem, the network or a subprocess.',
    patterns: '',
  },
  'mirror-ff.test.mjs': {
    scope:
      'Git is an injected fake that records its calls and answers from a table; nothing touches a repository, the network or a subprocess, and no push can happen.',
    patterns: '',
  },
  'drive-fetch.test.mjs': {
    scope:
      'The Drive client is always an injected fake, so nothing touches the network or a subprocess. Most tests use an in-memory file map as the destination; the main tests copy into a unique OS temporary directory, where one also writes an unrelated file, and remove it after each test.',
    patterns: 'filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=1',
  },
  'platform.test.mjs': {
    scope: 'Pure platform, version, and mount parsing predicates; no filesystem writes or subprocesses.',
    patterns: '',
  },
  'qualify-filters-local-url.test.mjs': {
    scope:
      'Drives the local qualification command with an injected stand-in runner and a root path that does not exist: the refusal under test comes before any git or file access, so the test performs no filesystem write, network or subprocess operation.',
    patterns: ``,
  },
  'qualify-filters-source-identity.test.mjs': {
    scope:
      'Disposable git repositories under unique OS temporary directories, removed after each test; git is run only inside them and the GPU run is an injected stand-in.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=1 filesystem-write:renameSync=1 filesystem-write:rmSync=2 filesystem-write:writeFileSync=1 subprocess:execFileSync=1`,
  },
  'quiet-command.test.mjs': {
    scope: 'Subprocess invocation is the command-wrapper behavior under test; review command and cwd.',
    patterns: `filesystem-write:mkdtempSync=2 filesystem-write:rmSync=2 filesystem-write:writeFileSync=3 subprocess:spawnSync=2`,
  },
  'recover-stale-auto-merge.test.mjs': {
    scope: 'Git and filesystem fixtures use temporary repositories and directories.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:mkdirSync=5 filesystem-write:mkdtempSync=5 filesystem-write:rmSync=8 filesystem-write:symlinkSync=2 filesystem-write:writeFileSync=55 subprocess:execFileSync=2 subprocess:spawnSync=7`,
  },
  'repo-state-directed-landing.test.mjs': {
    scope:
      'Creates and removes unique OS temporary Git fleets, freezes and thaws only the fixture main, and alters only fixture private Git metadata and index entries to exercise selected-path reports. Git setup and CLI children use isolated Git routing; no real repository or network is accessed. Further fixtures add a second repository with one linked worktree, a space-padded linked worktree, a whole fleet whose designated main checkout is itself space-padded, and directory, oversize and corrupt-reference variants of fixture metadata; each lives under the same temporary root and is removed with it.',
    patterns: `filesystem-write:mkdirSync=7 filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 filesystem-write:writeFileSync=16 subprocess:spawnSync=4 filesystem-write:rmSync=5`,
  },
  'repo-state-gate.test.mjs': {
    scope:
      'Git and filesystem fixtures use temporary repositories, and the scoped-landing cases damage only the private Git directory of a sibling worktree inside them; review child cwd and environment.',
    patterns: `filesystem-write:chmodSync=4 filesystem-write:mkdirSync=7 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=12 filesystem-write:symlinkSync=1 filesystem-write:utimesSync=1 filesystem-write:writeFileSync=29 subprocess:execFileSync=4 subprocess:spawnSync=13`,
  },
  'repo-state-gate-bounds.test.mjs': {
    scope:
      'Git answers, the WSL runtime probe and one file-system open are injected; fixtures are unique OS temporary directories holding administrative-directory gitdir files, removed after each test; a spy on existence and real-path lookups proves foreign paths are never opened. No real Git runs.',
    patterns: `filesystem-write:mkdirSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=2`,
  },
  'session-db-snapshot.test.mjs': {
    scope: 'Snapshot fixtures use temporary databases; copies are explicitly opened read-only.',
    patterns: `database-open:DatabaseSync:write-capable=2 filesystem-write:mkdtempSync=3 filesystem-write:rmSync=3 database-open:DatabaseSync:readOnly=2`,
  },
  'ssh-keepalive.test.mjs': {
    scope:
      'Git fixtures use a unique temporary repository under the OS temporary directory, removed afterwards; git runs only inside it with global and system config disabled.',
    patterns: `subprocess:execFileSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1`,
  },
  'stale-branch-files.test.mjs': {
    scope:
      "Git and filesystem fixtures use a unique temporary repository; the real pre-push hook runs inside it with copies of the check and `npm`/`node` stubs written under that repository, all removed with it. Tests damage or make unreadable that repository's own main ref file (the permission change is restored in a finally block), one removes its `.git` to re-initialise it with 64-character object ids, and two run the check from empty temporary directories that are removed in finally blocks.",
    patterns: `subprocess:execFileSync=1 filesystem-write:writeFileSync=6 filesystem-write:mkdtempSync=3 filesystem-write:rmSync=4 subprocess:spawnSync=3 filesystem-write:mkdirSync=2 filesystem-write:chmodSync=2`,
  },
  'king-landed.test.mjs': {
    scope:
      'Git fixtures (two bare remotes, clones including a shallow one, and a detached worktree) live under one unique OS temporary directory with global and system config disabled, removed after the file; one untracked file is written in a fixture clone to prove the command leaves its git directory alone.',
    patterns: `filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 subprocess:spawnSync=2 filesystem-write:rmSync=1 filesystem-write:writeFileSync=3`,
  },
  'king-reconcile-trailers.test.mjs': {
    scope:
      'One unique temporary Git repository under the OS temporary directory with global and system config disabled (the empty config is written inside it); the report script and its lib are copied into it and run there with npm, then everything is removed with it.',
    patterns: `filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 filesystem-write:writeFileSync=3 filesystem-write:mkdirSync=1 filesystem-write:cpSync=2 subprocess:spawnSync=1 filesystem-write:rmSync=1`,
  },
  'ticket-prior-work.test.mjs': {
    scope:
      'Git fixtures (bare origin, author and caller clones, a detached worktree) live under one unique OS temporary directory with global and system config disabled, removed after the file; the script under test runs with its TMPDIR inside it. One probe initialises a SHA-256 repository there, and one test wraps spawnSync to imitate an older git.',
    patterns: `filesystem-write:mkdtempSync=1 subprocess:execFileSync=1 filesystem-write:writeFileSync=4 subprocess:spawnSync=3 filesystem-write:mkdirSync=2 filesystem-write:rmSync=3`,
  },
  'tsc-guard.test.mjs': {
    scope:
      'Fixtures are temporary; shared node_modules is read for resolution and writes are gated by physical checkout ownership. The borrowed-bin cases link only between installer copies under one temporary directory.',
    patterns: `subprocess:spawnSync=10 filesystem-write:mkdtempSync=6 filesystem-write:writeFileSync=14 filesystem-write:rmSync=12 filesystem-write:mkdirSync=6 filesystem-write:symlinkSync=6 filesystem-write:cpSync=2 filesystem-write:appendFileSync=1`,
  },
  'workflow-action-pins.test.mjs': {
    scope: 'Reads the workflow files under .github/workflows; no writes, subprocesses or environment changes.',
    patterns: ``,
  },
  'worktree-inventory.test.mjs': {
    scope:
      'Writable databases are test fixtures; the machine session database is explicitly opened read-only. The Git wrapper moves a test ref during conflict analysis to verify commit pinning.',
    patterns: `database-open:DatabaseSync:readOnly=3 database-open:DatabaseSync:write-capable=12 filesystem-write:chmodSync=4 filesystem-write:mkdirSync=4 filesystem-write:mkdtempSync=19 filesystem-write:rmSync=65 filesystem-write:writeFileSync=31 process-env-write:assignment:<computed>=2 process-env-write:delete:<computed>=2 process-env-write:assignment:PATH=2 subprocess:execFileSync=91`,
  },
  'board-post-cap.test.mjs': {
    scope: 'Read-only document checks; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'free-model-validator.test.mjs': {
    scope: 'Unit tests with mocked fetch; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'free-subagent-launcher.test.mjs': {
    scope: 'Unit tests with mocked fetch and agentManager; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'handoff-import.test.mjs': {
    scope: 'Read-only document checks; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'orchestration-command-references.test.mjs': {
    scope: 'Read-only document checks; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'suite-budgets.test.mjs': {
    scope: 'Unit tests with mocked data; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'skills-mirrors.test.mjs': {
    scope:
      'Read-only skill bundle comparisons; one git check-ignore child reads the repository policy without mutation.',
    patterns: `subprocess:spawnSync=1`,
  },
  'sync-agent-skills.test.mjs': {
    scope:
      'Each case creates a disposable project and home under a unique OS temporary directory, copies the sync entrypoint and its lock helper into that fixture, writes canonical skills and generated mirrors only there, probes symlink and drift refusal, and removes the entire fixture after each test; late-edit cases preload a module into the child that applies one write or junction inside the same fixture; the child Node process uses the fixture home and never reaches the real checkout or network.',
    patterns: `filesystem-write:mkdirSync=14 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=3 filesystem-write:symlinkSync=5 filesystem-write:writeFileSync=24 subprocess:spawnSync=1`,
  },
  'test-write-boundaries.test.mjs': {
    scope: 'Self-test of the boundary scanner; test fixtures are inline strings, no external side effects.',
    patterns: '',
  },
  'vitest-worker-policy.test.mjs': {
    scope:
      'Pure worker-policy tests use in-memory environment/platform fixtures; no filesystem, subprocess, or database side effects.',
    patterns: '',
  },
  'tool-cache.test.mjs': {
    scope:
      'Throwaway checkout and toolchain directories (a private symlink farm of the real packages without the cache directories, one per case) are created only inside unique OS temporary directories and removed afterwards; the spawned children are two vitest runs rooted in those directories with --configLoader runner (so a cache write lands in the farm and never in the real node_modules) and read-only git queries (ls-files, check-ignore) against the repository.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=1 filesystem-write:writeFileSync=2 filesystem-write:symlinkSync=2 subprocess:spawnSync=3`,
  },
  'tool-descriptions.test.mjs': {
    scope: 'Read-only document checks; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'abandoned-preview.test.mjs': {
    scope: 'Unit tests with mocked functions; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'e2e-helper-coverage-receipt.test.mjs': {
    scope:
      'Read-only: parses this repository ci.yml and in-memory copies of it; the test performs no filesystem writes, subprocesses or network access.',
    patterns: '',
  },
  'e2e-timeout-contract.test.mjs': {
    scope: 'Read-only workflow and config analysis; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'ec2-unit-offload.test.mjs': {
    scope: 'Unit tests with mocked dependencies; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'native-chat-id.test.mjs': {
    scope: 'Pure function tests; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'openrouter-key-refresh.test.mjs': {
    scope: 'Unit tests with mocked spawn and fs; no actual filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'platform.test.mjs': {
    scope: 'Unit tests with mocked platform data; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'tmp-space-preflight.review.test.mjs': {
    scope:
      'Injected statfs and dependency-injected publishMain; the only real call is a read-only statfs of the OS temp directory; no filesystem write, subprocess or network.',
    patterns: ``,
  },
  'chat-search.tmpdir-allowlist.review.test.mjs': {
    scope:
      'One unique OS temporary directory per test holding one real directory and one symlink to it, removed after each test; chat-search is reloaded with TMPDIR stubbed; no process is spawned and no network is reached.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=1 filesystem-write:rmSync=1 filesystem-write:symlinkSync=1`,
  },
  'publish-main.until-delivered-model.test.mjs': {
    scope:
      'Dependency-injected publishMain over an in-memory fake git, a fake lease and a fake clock; no filesystem, subprocess or network.',
    patterns: ``,
  },
  'publication-guard.until-delivered-rows.review.test.mjs': {
    scope:
      'Disposable bare origin and mirror repositories, a work clone and push counters live under one unique OS temporary directory removed after each test; git runs with the global and system config disabled, the CI reader is injected, the lease file is written inside that clone, and no real remote or network is reachable.',
    patterns: `filesystem-write:chmodSync=1 filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=1 filesystem-write:renameSync=1 filesystem-write:rmSync=4 filesystem-write:writeFileSync=3 subprocess:execFileSync=1`,
  },
  'ci-push-guard.rate-limit-review.test.mjs': {
    scope:
      'Rate-limit header and back-off arithmetic against an injected fake fetch and a fake clock; no network, filesystem or subprocess.',
    patterns: ``,
  },
  'publication-guard.rate-limit-reason.test.mjs': {
    scope: 'Injected wait rejection only; no filesystem, network or subprocess.',
    patterns: ``,
  },
  'publication-graph.review.test.mjs': {
    scope:
      'Disposable work repository, linked worktree, two local bare remotes and a recording pre-push wrapper in one unique OS temporary directory per test, removed afterwards; scripts are copied from this repository into it (read-only source) and the forged replace and graft fixtures live only inside those disposable repositories. Children are git, node and the tracked hook with isolated configuration and no network. Skipped on Windows like publication-batch.test.mjs.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:cpSync=2 filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=2 filesystem-write:writeFileSync=11 subprocess:execFileSync=1 subprocess:spawnSync=2`,
  },
  'publication-graph.test.mjs': {
    scope:
      'Disposable local Git repositories and graft/replace fixtures in unique OS temporary directories, removed after each test. Git subprocesses have isolated configuration and no network remotes.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=2 subprocess:spawnSync=1`,
  },
  'publication-batch.test.mjs': {
    scope:
      'Disposable work repository, linked worktree, two local bare remotes and their hooks, created under one unique OS temporary directory per test and removed afterwards; scripts and approved workflow fixture bytes are copied from this repository (read-only source). Children are git, npm, node and the fixture hooks, with an isolated HOME and git config and every inherited GIT_*/PH_* variable removed; the one hook that kills a process kills its own parent receive-pack. No network. Skipped on Windows.',
    patterns: `filesystem-write:chmodSync=3 filesystem-write:cpSync=3 filesystem-write:mkdirSync=4 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=3 filesystem-write:writeFileSync=17 subprocess:execFileSync=1 subprocess:spawnSync=6`,
  },
  'pinned-git-transport.test.mjs': {
    scope:
      'Disposable local Git repositories, rewrite configuration and gate receipts live only in unique OS temporary directories removed after each test; subprocesses run Git and a test-owned hook without network access.',
    patterns: `filesystem-write:mkdirSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=6 subprocess:spawnSync=1`,
  },
  'publish-main.test.mjs': {
    scope:
      'Dependency-injected Git command simulations; no real filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'publish-main.review.test.mjs': {
    scope:
      'Independent mutation review of publish-main (PEWORK-410): dependency-injected git, lease, CI wait, gate and proof store; the two remotes are numbers; no real filesystem mutations, subprocesses, network or database access.',
    patterns: '',
  },
  'publication-lib.review.test.mjs': {
    scope:
      'Independent mutation review of the publication batch, guard and temp-space helpers (PEWORK-410): pure functions with injected readers plus one lease file inside a unique OS temporary directory removed after each test; no subprocess, network or database access.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=4`,
  },
  'publish-main.cli.review.test.mjs': {
    scope:
      'Independent review of the publish-main command line (PEWORK-410): the child process runs in a disposable repository with no remote and GIT_SSH_COMMAND=/usr/bin/false inside one unique OS temporary directory removed after each test, so no case can reach a network or a real remote; HOME, TMPDIR and the temp-space floor are set by the test.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 subprocess:spawnSync=2`,
  },
  'pinned-git-transport.review.test.mjs': {
    scope:
      'Independent mutation review of the pinned transport (PEWORK-410): disposable local bare repositories, hook scripts and stub ssh programs live only in unique OS temporary directories removed after each test; one case points TMPDIR at a scratch directory inside that fixture and restores it in a finally block; no network.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:mkdirSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=2 filesystem-write:writeFileSync=6 process-env-write:assignment:TMPDIR=2 process-env-write:delete:TMPDIR=1 subprocess:spawnSync=3`,
  },
  'tmp-space-preflight.test.mjs': {
    scope:
      'Pure policy tests with an injected statfs and dependency-injected publishMain; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'ssh-origin-keepalive.test.mjs': {
    scope: 'Pure policy and text-handling tests; no filesystem mutations, subprocesses, or database access.',
    patterns: '',
  },
  'publish-main-ssh.test.mjs': {
    scope:
      'Disposable Git repositories, a stub ssh executable, test pre-push hook and its call log are created only under a unique OS temporary directory that is removed after each test; the spawned children are git (and the publisher itself) and, as the oracle for the command-line reading of the keepalive, the local OpenSSH client asked with `-G` to print its configuration against a test-owned ssh_config (no Match exec, no connection). Skipped on Windows.',
    patterns: `filesystem-write:chmodSync=3 filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=2 filesystem-write:rmSync=1 filesystem-write:writeFileSync=8 subprocess:spawnSync=5`,
  },

  'king-agent-client.test.mjs': {
    scope:
      'Unit tests drive the client through in-memory fake runtime and transport objects (vi.fn); no filesystem, subprocess, network or database access. Classified here by PEWORK-268 because PEWORK-388 landed the file on main without an entry.',
    patterns: '',
  },
  'king-stale-handoff-receipt.test.mjs': {
    scope:
      'Pure in-memory receipt-builder tests over synthetic owner, candidate, hold and host evidence; no filesystem, subprocess, network, database or live coordination access.',
    patterns: '',
  },
  'king-obligation-reconciliation.test.mjs': {
    scope:
      'Pure in-memory reconciliation tests over synthetic obligation and inbox snapshots; no filesystem, subprocess, network or database access.',
    patterns: '',
  },
  'king-context-projection-identity.test.mjs': {
    scope:
      'Pure in-memory tests of compact-projection row identity over invented inbox and work item header rows; no filesystem, subprocess, environment, network or database access, and no King call is made.',
    patterns: '',
  },
  'king-context-legacy-links.test.mjs': {
    scope:
      'Pure in-memory tests of the King compact-context formatter over invented, anonymised inbox and work item rows (including deep-frozen inputs to prove nothing is mutated); no filesystem, subprocess, environment, network or database access, and no King call is made.',
    patterns: '',
  },
  'process-identity.test.mjs': {
    scope:
      'Unit tests with mocked procfs and injected runners; the one real-runtime smoke test runs the lookup (read-only procfs or one bounded ps/PowerShell query) through an observer that only records what the runner returned, and nothing is written.',
    patterns: '',
  },
  'windows-process-tree.test.mjs': {
    scope: 'Unit tests with mocked spawn; no actual subprocesses, filesystem mutations, or database access.',
    patterns: '',
  },
  'windows-command-shim.test.mjs': {
    scope:
      'Windows-only test fixtures create temporary files under unique OS temporary directories; skipped on non-Windows.',
    patterns: `filesystem-write:mkdtempSync=11 filesystem-write:writeFileSync=9 filesystem-write:rmSync=11 filesystem-write:mkdirSync=1`,
  },
  'wsl-checkout-preflight.test.mjs': {
    scope:
      'Most cases run on an in-memory filesystem. The installer cases copy scripts/ under unique OS temporary directories and run it with no git on PATH, or in a disposable repository with global and system config disabled; the directories are removed afterwards.',
    patterns: `filesystem-write:rmSync=1 filesystem-write:mkdtempSync=2 filesystem-write:cpSync=3 filesystem-write:writeFileSync=4 subprocess:spawnSync=4`,
  },
  'wsl-landing-preflight.test.mjs': {
    scope:
      'A disposable Git repository and copies of scripts/ live under one unique OS temporary directory with global and system config disabled, removed after the file; the copied landing command runs with no git on PATH.',
    patterns: `subprocess:execFileSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:cpSync=2 filesystem-write:writeFileSync=2 subprocess:spawnSync=1`,
  },
  'wsl-registration-gaps.test.mjs': {
    scope:
      'A disposable Git repository, a copy of scripts/ and symbolic links stand in for the checkout under one unique OS temporary directory with global and system config disabled; no real Windows mount is touched; removed after the file; skipped on Windows.',
    patterns: `subprocess:execFileSync=2 filesystem-write:cpSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:symlinkSync=4 filesystem-write:writeFileSync=3 filesystem-write:mkdirSync=1`,
  },
  'wsl-landing-installer-gaps.test.mjs': {
    scope:
      'A disposable Git repository and copies of scripts/ live under one unique OS temporary directory with global and system config disabled, removed after the file; the copied landing command and installer run against a recording stand-in for the native helper; skipped on Windows.',
    patterns: `subprocess:execFileSync=2 filesystem-write:mkdtempSync=1 filesystem-write:cpSync=2 filesystem-write:writeFileSync=2 filesystem-write:rmSync=1 filesystem-write:mkdirSync=1 subprocess:spawnSync=2`,
  },
  'wsl-identity-marker.test.mjs': {
    scope:
      'Disposable Git repositories with a planted link, pipe, directory or oversized file as the identity marker, and one swapped Git directory, all under one unique OS temporary directory with global and system config disabled; no real Windows mount is touched; removed after the file; skipped on Windows.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=3 subprocess:execFileSync=7 filesystem-write:writeFileSync=7 filesystem-write:symlinkSync=5 filesystem-write:mkdirSync=1 filesystem-write:renameSync=1`,
  },
  'wsl-identity-marker.registration.test.mjs': {
    scope:
      'A disposable Git repository and a symbolic link stand in for the identity marker under one unique OS temporary directory with global and system config disabled; no real Windows mount is touched; removed after the file; skipped on Windows.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 subprocess:execFileSync=4 filesystem-write:writeFileSync=1 filesystem-write:symlinkSync=1`,
  },
  'wsl-automount-native-mnt.open-defect.test.mjs': {
    scope:
      'Pure in-memory file system and fixed mount tables handed to the helper; nothing is written, no subprocess, no network.',
    patterns: ``,
  },
  'wsl-setup.test.mjs': {
    scope:
      'Linux-only test fixtures create temporary files under unique OS temporary directories; skipped on non-Linux.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=3 filesystem-write:copyFileSync=1 filesystem-write:writeFileSync=5 filesystem-write:chmodSync=3 filesystem-write:rmSync=1 subprocess:spawnSync=1`,
  },
  'secrets.test.mjs': {
    scope:
      'Unit tests with one subprocess invocation to exercise regex backtracking; the child process is short-lived and isolated.',
    patterns: `subprocess:spawnSync=1`,
  },
  'task-start.test.mjs': {
    scope:
      'Task provisioning fixtures use unique temporary Git repositories, including bare clones and registered main checkouts; worktree, hook, and install operations stay within each fixture. Temporary directories are cleaned up after each test.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:mkdirSync=6 filesystem-write:mkdtempSync=6 filesystem-write:rmSync=4 filesystem-write:symlinkSync=2 filesystem-write:utimesSync=1 filesystem-write:writeFileSync=9 subprocess:execFileSync=17`,
  },
  'ph-lock.test.mjs': {
    scope:
      'Lock integration tests spawn temporary Node processes and create temporary lock directories; they exercise keeper crashes, process-group drainage, and release failures. Fixture lock records, markers, and executable shims are created under unique temporary directories and cleaned up in afterEach.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:mkdirSync=8 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:symlinkSync=1 filesystem-write:writeFileSync=21 subprocess:spawn=20 subprocess:spawnSync=8`,
  },
  'reference-transaction.test.mjs': {
    scope:
      'Git reference transaction hook tests create temporary repositories under unique OS temporary directories; cleaned up in afterEach.',
    patterns: `subprocess:spawnSync=1 filesystem-write:mkdtempSync=1 filesystem-write:writeFileSync=5 filesystem-write:rmSync=1 filesystem-write:mkdirSync=1`,
  },
  'ownership-orchestration.test.mjs': {
    scope:
      'Git and filesystem fixtures create temporary repositories and archives under unique OS temporary directories; cleaned up in afterEach. The process-scan cases make empty unique temporary directories and run a read-only node child (directly and under /bin/sh) with its cwd inside them. The adoption-race cases hard-link an owner record inside the fixture Git directory.',
    patterns: `filesystem-write:mkdtempSync=3 subprocess:execFileSync=5 filesystem-write:writeFileSync=11 filesystem-write:rmSync=1 filesystem-write:mkdirSync=7 subprocess:spawnSync=2 filesystem-write:utimesSync=2 filesystem-write:linkSync=1`,
  },
  'path-identity.test.mjs': {
    scope:
      'Filesystem fixtures create temporary directories under unique OS temporary directories; skipped on non-Linux for symlink tests; cleaned up in afterEach.',
    patterns: `filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=3 filesystem-write:rmSync=1 filesystem-write:symlinkSync=3 filesystem-write:writeFileSync=1 subprocess:execFileSync=1`,
  },
  'landing-converge-identity.test.mjs': {
    scope:
      'Creates a disposable Git checkout under a unique OS temporary directory to test freeze manifest identity. Teardown restores permissions and removes the fixture.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:mkdirSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:writeFileSync=4 subprocess:execFileSync=2`,
  },
  'landing-crash.test.mjs': {
    scope:
      'Landing fault-injection tests create temporary Git repositories and spawn child processes under unique OS temporary directories; cleaned up in afterEach.',
    patterns: `subprocess:execFileSync=2 filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=4 filesystem-write:writeFileSync=13 filesystem-write:copyFileSync=1 filesystem-write:chmodSync=1 filesystem-write:rmSync=1 process-env-write:assignment:PH_LANDING_MODE=4 process-env-write:delete:PH_LANDING_MODE=2 subprocess:spawn=2 subprocess:spawnSync=7 filesystem-write:utimesSync=1`,
  },
  'main-landing-watcher-supervision.test.mjs': {
    scope:
      'Watcher supervision tests write owner.json fixtures under unique OS temporary directories (mkdtempSync); cleaned up in afterEach.',
    patterns: `filesystem-write:mkdirSync=1 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=3 filesystem-write:writeFileSync=3`,
  },
  'main-landing-alert.test.mjs': {
    scope:
      'Main landing alert tests create temporary Git repositories and spawn child processes under unique OS temporary directories; cleaned up in afterEach.',
    patterns: `filesystem-write:linkSync=1 filesystem-write:mkdirSync=7 filesystem-write:mkdtempSync=28 filesystem-write:renameSync=1 filesystem-write:rmSync=2 filesystem-write:symlinkSync=2 filesystem-write:utimesSync=1 filesystem-write:writeFileSync=25 subprocess:spawn=2 subprocess:spawnSync=19`,
  },
  'main-landing-refreeze-landed.open-defect.test.mjs': {
    scope:
      'Open-defect tripwires for the ordinary land path when only the refreeze fails: temporary Git repositories with fabricated lease records under unique OS temporary directories (mkdtempSync), a shell stand-in for git that fails one read, and cleanup in afterEach.',
    patterns: `filesystem-write:chmodSync=1 filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=5 filesystem-write:writeFileSync=11 subprocess:spawnSync=2`,
  },
  'blocked-recovery-status-summary.review.test.mjs': {
    scope: 'Pure functions over in-memory prepared-merge states; no filesystem, network or subprocess operations.',
    patterns: ``,
  },
  'e2e-memory-routes.playwright-parse.test.mjs': {
    scope:
      'Pure mocked memory-guard assertions and a read-only parse of the installed Playwright option table; no writes or subprocesses.',
    patterns: ``,
  },
  'e2e-memory-routes.open-defect.test.mjs': {
    scope: 'Pure mocked memory-guard assertions on argument lists; no writes or subprocesses.',
    patterns: ``,
  },
  'main-landing-blocked-recovery.test.mjs': {
    scope:
      'Blocked-landing recovery tests create temporary Git repositories with fabricated lease records under unique OS temporary directories (mkdtempSync), plus one plain temporary directory that is not a repository and a stand-in board script inside a fixture that appends to a log in that fixture. afterEach thaws their recovery replacements before removing the fixtures. The prepared-merge status tests also bump file modification times (utimesSync) and put an executable shell stand-in for git, made with chmodSync, ahead of the real one on PATH; the post-landing-step tests do the same with a stand-in inside their fixture that fails one named read while a flag file exists. The owner-confirmed release and takeover tests replace the board script of the fixture repository with the same kind of stand-in.',
    patterns: `filesystem-write:chmodSync=2 filesystem-write:mkdirSync=8 filesystem-write:mkdtempSync=2 filesystem-write:rmSync=18 filesystem-write:utimesSync=1 filesystem-write:writeFileSync=44 subprocess:spawnSync=5`,
  },
  'kilo-project-boundary.test.mjs': {
    scope:
      'Filesystem fixtures create temporary directories under unique OS temporary directories using async fs API; cleaned up in finally block.',
    patterns: `filesystem-write:mkdtemp=2 filesystem-write:mkdir=9 filesystem-write:writeFile=3 filesystem-write:rm=3 filesystem-write:symlink=1`,
  },
  'recovery-land.test.mjs': {
    scope:
      'Disposable old and recovery clones, bare endpoints, adopted source, authority module and isolated board/lock/config under unique OS temporary directories. The real task provisioning, reference hook and supervised CAS only touch fixture Git state; no hosted transport or live King. Teardown thaws and removes the fixture; skipped on Windows.',
    patterns: `filesystem-write:copyFileSync=1 filesystem-write:mkdirSync=3 filesystem-write:mkdtempSync=1 filesystem-write:renameSync=2 filesystem-write:rmSync=7 filesystem-write:symlinkSync=1 filesystem-write:writeFileSync=13 subprocess:spawnSync=1`,
  },
  'landing-cas.test.mjs': {
    scope:
      'CAS landing tests create temporary Git repositories under unique OS temporary directories; cleaned up in afterEach.',
    patterns: `filesystem-write:chmodSync=7 filesystem-write:linkSync=3 filesystem-write:mkdirSync=13 filesystem-write:mkdtempSync=9 filesystem-write:rmSync=2 filesystem-write:symlinkSync=3 filesystem-write:writeFileSync=47 subprocess:execFileSync=4`,
  },
  'codex-family.test.mjs': {
    scope:
      'Codex family tests create temporary databases and rollout files under unique OS temporary directories; cleaned up in afterEach.',
    patterns: `database-open:DatabaseSync:write-capable=1 filesystem-write:appendFileSync=1 filesystem-write:mkdirSync=2 filesystem-write:mkdtempSync=1 filesystem-write:rmSync=1 filesystem-write:symlinkSync=2 filesystem-write:writeFileSync=11`,
  },
  'free-model-pool-state.test.mjs': {
    scope:
      'State tests create temporary JSON state files under unique OS temporary directories using async fs API; cleaned up in finally block.',
    patterns: `filesystem-write:mkdtemp=1 filesystem-write:rm=1`,
  },
};

const SHARED_READS = [
  {
    file: 'e2e-run.test.mjs',
    resource: 'the worktree .kilo/e2e-last-run.json and virtual E2E sentinel',
    evidence: "const LIVE_RUN_RECORD = join(REPO_ROOT, '.kilo', 'e2e-last-run.json');",
    rule: 'The run record is read only as a tripwire; every run injects a temporary runRecordPath, and sentinel checks use a temporary board.',
  },
  {
    file: 'tsc-guard.test.mjs',
    resource: 'ancestor node_modules/.bin/tsc',
    evidence: 'function requireOwnership()',
    rule: 'Resolution may inspect an ancestor install; mutation tests return unless physical-path ownership is established.',
  },
  {
    file: 'worktree-inventory.test.mjs',
    resource: 'the machine Kilo session database',
    evidence: "new DatabaseSync(resolve(process.env.HOME, '.local/share/kilo/kilo.db'), { readOnly: true })",
    rule: 'The optional machine database is opened read-only and closed in a finally block.',
  },
];

const PROCESS_ENV_WRITES = [
  {
    file: 'merge-takeover-guard.test.mjs',
    keys: ['PATH', 'REAL_GIT_PATH'],
    evidence: 'const previousPath = process.env.PATH;',
    rule: 'These process-wide overrides are restored in finally blocks; this is not a filesystem write.',
  },
];

function summarize(findings) {
  const counts = new Map();
  for (const { kind, api } of findings) {
    const key = `${kind}:${api}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, count]) => `${key}=${count}`).sort();
}

function findingsWithLines(findings) {
  const grouped = new Map();
  for (const { kind, api, line } of findings) {
    const key = `${kind}:${api}`;
    const lines = grouped.get(key) ?? [];
    lines.push(line);
    grouped.set(key, lines);
  }
  return [...grouped].map(([key, lines]) => `${key} at ${lines.join(', ')}`).join('; ');
}

describe('script-test resource boundary audit', () => {
  it('recognizes supported write, process, SQLite, and environment patterns without counting reads', () => {
    const source = `
      import { writeFileSync as write, readFileSync } from 'node:fs';
      import * as fs from 'node:fs/promises';
      import { promises as fsPromises } from 'node:fs';
      import { execFileSync as execute } from 'node:child_process';
      import { DatabaseSync } from 'node:sqlite';
      const legacyFs = require('node:fs');
      const dynamicFs = await import('node:fs');
      write('fixture', 'data');
      fs.writeFile('fixture', 'data');
      fsPromises.writeFile('fixture', 'data');
      legacyFs.appendFileSync('fixture', 'data');
      dynamicFs.writeFileSync('fixture', 'data');
      readFileSync('shared');
      execute('git', ['status']);
      process['env'] = {};
      process.env.PATH = '/fixture/bin';
      delete process.env['REAL_GIT_PATH'];
      process.env[dynamicKey] = 'value';
      Object.assign(process.env, { CI: 'true' });
      process.env.RETRY_COUNT++;
      --process.env.RETRY_COUNT;
      new DatabaseSync(':memory:');
      new DatabaseSync('/shared/read-only.db', { readOnly: true });
      new DatabaseSync('/shared/overridden.db', { readOnly: true, readOnly: false });
      new DatabaseSync('/shared/spread-after.db', { readOnly: true, ...options });
      new DatabaseSync('/shared/explicit-after-spread.db', { ...options, readOnly: true });
      new DatabaseSync('/shared/computed-after.db', { readOnly: true, [optionName]: false });
    `;

    expect(scanTestSource(source, 'fixture.test.mjs').map(({ kind, api }) => `${kind}:${api}`)).toEqual([
      'filesystem-write:writeFileSync',
      'filesystem-write:writeFile',
      'filesystem-write:writeFile',
      'filesystem-write:appendFileSync',
      'filesystem-write:writeFileSync',
      'subprocess:execFileSync',
      'process-env-write:assignment:<object>',
      'process-env-write:assignment:PATH',
      'process-env-write:delete:REAL_GIT_PATH',
      'process-env-write:assignment:<computed>',
      'process-env-write:Object.assign:<object>',
      'process-env-write:update:RETRY_COUNT',
      'process-env-write:update:RETRY_COUNT',
      'database-open:DatabaseSync:write-capable',
      'database-open:DatabaseSync:readOnly',
      'database-open:DatabaseSync:write-capable',
      'database-open:DatabaseSync:write-capable',
      'database-open:DatabaseSync:readOnly',
      'database-open:DatabaseSync:write-capable',
    ]);
  });

  it('parses TypeScript test files when the derived tree contains them', () => {
    const source = `
      import { writeFileSync } from 'node:fs';
      const fixture: string = '/tmp/fixture';
      writeFileSync(fixture, 'content');
    `;

    expect(scanTestSource(source, 'fixture.test.ts')).toMatchObject([
      { kind: 'filesystem-write', api: 'writeFileSync', line: 4 },
    ]);
  });

  it('detects file descriptor and other filesystem write APIs', () => {
    const source = `
      import { open, openSync, write, writeSync, writev, writevSync, ftruncate, ftruncateSync, fchmod, fchmodSync, fchown, fchownSync, futimes, futimesSync } from 'node:fs';
      import { cp, cpSync, mkdtempDisposableSync } from 'node:fs';
      import { cp as copyTree, mkdtempDisposable, open as openPromises } from 'node:fs/promises';
      const fd = openSync('file', 'w');
      open('file', 'a', (err, fd) => { write(fd, Buffer.from('x')); });
      openPromises('file', 'w+').then(fd => { writev(fd, [Buffer.from('x')]); });
      cpSync('source', 'destination');
      cp('source', 'destination');
      mkdtempDisposableSync('/tmp/fixture-');
      copyTree('source', 'destination');
      mkdtempDisposable('/tmp/fixture-');
      write(fd, Buffer.from('x'));
      writeSync(fd, Buffer.from('x'));
      writev(fd, [Buffer.from('x')]);
      writevSync(fd, [Buffer.from('x')]);
      ftruncate(fd, 10);
      ftruncateSync(fd, 10);
      fchmod(fd, 0o644);
      fchmodSync(fd, 0o644);
      fchown(fd, 1000, 1000);
      fchownSync(fd, 1000, 1000);
      futimes(fd, new Date(), new Date());
      futimesSync(fd, new Date(), new Date());
    `;

    const findings = scanTestSource(source, 'fd-apis.test.mjs').map(({ kind, api }) => `${kind}:${api}`);
    expect(findings).toContain('filesystem-write:openSync');
    expect(findings).toContain('filesystem-write:open');
    expect(findings).toContain('filesystem-write:cp');
    expect(findings).toContain('filesystem-write:cpSync');
    expect(findings).toContain('filesystem-write:mkdtempDisposable');
    expect(findings).toContain('filesystem-write:mkdtempDisposableSync');
    expect(findings).toContain('filesystem-write:write');
    expect(findings).toContain('filesystem-write:writeSync');
    expect(findings).toContain('filesystem-write:writev');
    expect(findings).toContain('filesystem-write:writevSync');
    expect(findings).toContain('filesystem-write:ftruncate');
    expect(findings).toContain('filesystem-write:ftruncateSync');
    expect(findings).toContain('filesystem-write:fchmod');
    expect(findings).toContain('filesystem-write:fchmodSync');
    expect(findings).toContain('filesystem-write:fchown');
    expect(findings).toContain('filesystem-write:fchownSync');
    expect(findings).toContain('filesystem-write:futimes');
    expect(findings).toContain('filesystem-write:futimesSync');
  });

  it('fails closed when a source file cannot be parsed', () => {
    expect(() => scanTestSource('const broken = ;', 'broken.test.mjs')).toThrow('Could not parse broken.test.mjs');
  });

  it('keeps the dist alias guarded and serialized like the primary build', () => {
    const scripts = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')).scripts;

    expect(scripts.dist).toContain('ph-heavy.mjs dist -- vite build');
    expect(scripts.predist).toContain('assert-worktree.mjs');
  });

  it('derives every script test and requires exact reviewed pattern classifications', { timeout: 30_000 }, () => {
    const tests = scriptTests();
    const names = new Set(tests.map(({ name }) => name));
    const unclassified = [];
    const stale = [];

    for (const { name, findings } of tests) {
      const expected = REVIEWED[name];
      if (findings.length > 0 && !expected) {
        unclassified.push(`${name}: ${findingsWithLines(findings)}`);
        continue;
      }
      if (!expected) continue;

      expect(
        [expected.scope, expected.scopeExtension].filter(Boolean).join(' '),
        `${name} needs a reviewed resource scope`
      ).toBeTruthy();
      const actualPatterns = summarize(findings);
      const expectedPatterns = [expected.patterns, expected.patternExtension]
        .filter((patterns) => patterns?.trim())
        .flatMap((patterns) => patterns.trim().split(/\s+/))
        .sort();
      if (JSON.stringify(actualPatterns) !== JSON.stringify(expectedPatterns)) {
        stale.push(`${name}: expected [${expectedPatterns.join(', ')}], found [${findingsWithLines(findings)}]`);
      }
    }

    const missingFiles = Object.keys(REVIEWED).filter((name) => !names.has(name));
    expect(unclassified, 'new write-shaped patterns need explicit classification').toEqual([]);
    expect(stale, 'changed resource patterns need review and an updated classification').toEqual([]);
    expect(missingFiles, 'classifications must refer to discovered script tests').toEqual([]);
  });

  it('requires explicit classification for tests with zero detected side effects', { timeout: 30_000 }, () => {
    const tests = scriptTests();
    const unclassifiedZeroFindings = [];
    for (const { name, findings } of tests) {
      if (findings.length === 0 && !REVIEWED[name]) {
        unclassifiedZeroFindings.push(name);
      }
    }
    expect(unclassifiedZeroFindings, 'tests with zero findings must be explicitly classified in REVIEWED').toEqual([]);
  });

  it('keeps intentional shared reads and their boundaries explicit', { timeout: 30_000 }, () => {
    const tests = new Map(scriptTests().map(({ name }) => [name, true]));
    for (const { file, resource, evidence, rule } of SHARED_READS) {
      expect(tests.has(file), `${file} must remain in the derived scan`).toBe(true);
      expect(resource, `${file} needs a named shared resource`).toBeTruthy();
      expect(rule, `${file} needs a bounded read/write rule`).toBeTruthy();
      const source = readFileSync(join(TEST_DIRECTORY, file), 'utf8');
      expect(source, `${file} must retain the evidence for ${resource}`).toContain(evidence);
    }
  });

  // This derives and parses every script test; its isolated run exceeded 5s at 6.5s.
  it('keeps process-wide environment mutation separate from filesystem writes', { timeout: 30_000 }, () => {
    const tests = new Map(scriptTests().map(({ name, findings }) => [name, findings]));
    for (const { file, keys, evidence, rule } of PROCESS_ENV_WRITES) {
      const findings = tests.get(file);
      expect(findings, `${file} must remain in the derived scan`).toBeDefined();
      expect(rule, `${file} needs a process-state classification`).toBeTruthy();
      expect(readFileSync(join(TEST_DIRECTORY, file), 'utf8')).toContain(evidence);
      for (const key of keys) {
        expect(
          findings.some(({ kind, api }) => kind === 'process-env-write' && api.includes(key)),
          `${file} must flag process.env.${key}`
        ).toBe(true);
      }
    }
  });
});
