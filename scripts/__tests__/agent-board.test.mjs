/**
 * The board's tests, at the layer where its guarantees live: two processes
 * racing for one claim, a lease that runs out under a live task, a file that two
 * agents both believe is theirs, and a fixer trying to verify their own fix.
 *
 * Each test gets its own directory, so nothing here depends on the operator's
 * real board, and a test that leaks a lock cannot reach the next one.
 *
 * The claim-exclusivity test spawns real processes on purpose. Two connections
 * in one process share a thread and a connection pool; separate OS processes,
 * launched at the same instant against a database that does not exist yet, are
 * the situation the board actually has to survive when a swarm wakes up, and
 * they found two defects the in-process tests could not: a lost claim race
 * hidden by a shared process, and `SQLITE_BUSY` on the very first open.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Board,
  BoardError,
  DEFAULT_LEASE_MS,
  IDLE_LIVE_MS,
  MAX_MESSAGE_CHARS,
  isImportedOrigin,
  normalizePaths,
  parseDuration,
} from '../lib/agent-board/db.mjs';
import { resolveIdentity } from '../lib/agent-board/identity.mjs';
import { formatDoctorFinding, run } from '../agent-board.mjs';

/**
 * This file's budget, and the reason it is not Vitest's default 5s.
 *
 * The "the command line" block below drives the real CLI, so each of its tests
 * costs one or more `execFileSync`/`spawn` of a Node process that loads
 * `node:sqlite`, and the ones that assert a ranking file a handful of issues
 * first. A cold CLI call is ~60-80ms from a shell; what a test costs here is
 * spawn count, not computation.
 *
 * The default is not merely tight for that, it is at the measured cost of this
 * file's own slowest test. What a span costs here is process spawns, and spawns
 * cost whatever the machine is doing, so the figure is an OBSERVATION OF ONE RUN
 * and not a property of the file: 4.5s across three isolated runs on an idle
 * machine, and 2.9s when the same file was measured again on a busier day with 93
 * worktrees live. Nothing about the tests changed. Read the HEADROOM rather than
 * the figure — 20s against the worst span this file has been seen to take is 4x
 * to 7x — because surviving a loaded machine is the property that has to hold. A
 * budget at the value of the work it is timing has no such property, and
 * `npm run test` has already reported a test from this block failing with no code
 * change.
 *
 * What is deliberately NOT claimed here: any contention factor. A full 266-file
 * run was measured against these same tests and came out FASTER per test than the
 * three-file run (median 0.45x, max 1.1x), so "a full run is N times slower" is
 * not a thing this suite can currently support. The headroom below is stated for
 * what it is: room for a machine several times more loaded than the one these
 * figures were taken on.
 *
 * This is a BUDGET, not a threshold. It cannot turn a failing assertion green: it
 * only decides how long a test may run before the harness reports it, and no
 * assertion below is changed by it. Its cost is that a genuinely hung test takes
 * 20s to be reported instead of 5s.
 *
 * A per-test `it(name, fn, timeout)` argument still wins over this, and the six
 * tests below that already declare one keep it.
 */
// Raised from 20 s to 60 s (PEWORK-299 publish), then to 180 s: under a loaded push gate a different CLI test timed out on each attempt.
vi.setConfig({ testTimeout: 180_000 });

describe('doctor finding output', () => {
  it('does not describe a worktree as gone when only its lease expired', () => {
    expect(
      formatDoctorFinding({
        kind: 'expired-lock',
        path: 'scripts/example.mjs',
        agent: 'task/example',
        worktree: '/repo/example',
      })
    ).toBe('  expired-lock scripts/example.mjs — task/example');
  });

  it('names a missing worktree only for a missing-worktree finding', () => {
    expect(
      formatDoctorFinding({
        kind: 'dead-worktree-lock',
        path: 'scripts/example.mjs',
        agent: 'task/example',
        worktree: '/repo/example',
      })
    ).toBe('  dead-worktree-lock scripts/example.mjs — task/example (/repo/example is gone)');
  });

  it('names a missing worktree for a dead-worktree finding', () => {
    expect(
      formatDoctorFinding({
        kind: 'dead-worktree',
        path: 'scripts/example.mjs',
        agent: 'task/example',
        worktree: '/repo/example',
      })
    ).toBe('  dead-worktree scripts/example.mjs — task/example (/repo/example is gone)');
  });

  it('reports retained live locks without claiming the worktree is gone', () => {
    expect(
      formatDoctorFinding({
        kind: 'expired-lock',
        path: 'scripts/example.mjs',
        agent: 'task/example',
        worktree: '/repo/example',
        files_retained: [{ path: 'src/held-by-b.ts', agent_id: 'task/contributor' }],
      })
    ).toBe(
      '  expired-lock scripts/example.mjs — task/example; live file locks remain held: src/held-by-b.ts by task/contributor'
    );
  });
});

/**
 * The CLI as a filesystem path, for spawning.
 *
 * `import.meta.url` is NOT usable here: under the root jsdom project it is an
 * `http://localhost/...` URL, so spawning it means asking node to load a web
 * page. `import.meta.dirname` is the real directory, and the fallback covers a
 * runner that does not provide it.
 */
const CLI = resolve(import.meta.dirname ?? process.cwd(), '..', 'agent-board.mjs');
const PACKAGE_JSON = resolve(import.meta.dirname ?? process.cwd(), '..', '..', 'package.json');

let dir;
const agents = {};
let clock = Date.parse('2026-09-28T12:00:00.000Z');
const openBoards = [];

const identityFor = (agentId) =>
  (agents[agentId] ??= {
    agentId,
    kind: 'kilo',
    worktree: join(dir, `wt-${agentId}`),
    branch: `feat/${agentId}`,
    sessionId: `run-${agentId}`,
    pid: 1000,
    meta: {},
  });

/** A clock the test moves by hand, so lease expiry is tested, not waited for. */
const boardFor = (agentId) => {
  const board = new Board({
    dir,
    identity: identityFor(agentId),
    now: () => clock,
  }).open();
  openBoards.push(board);
  return board;
};

const ensureAgentWorktree = (agentId) => mkdirSync(identityFor(agentId).worktree, { recursive: true });

/**
 * A board on the real clock, for the tests that are about two processes seeing
 * one database rather than about lease arithmetic. A lease written by one board
 * on an injected clock and read by another on the real one expires at a moment
 * neither party chose, which is a test artefact and not a defect.
 */
const liveBoardFor = (agentId) => {
  const board = new Board({ dir, identity: identityFor(agentId) }).open();
  openBoards.push(board);
  return board;
};

const advance = (ms) => {
  clock += ms;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-board-test-'));
  clock = Date.parse('2026-09-28T12:00:00.000Z');
  for (const key of Object.keys(agents)) delete agents[key];
});

afterEach(() => {
  while (openBoards.length > 0) {
    const board = openBoards.pop();
    try {
      board?.close();
    } catch {
      /* best-effort close before directory removal */
    }
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the board is testable where it is going to run', () => {
  /**
   * A load-bearing assumption, stated as narrowly as it is true: the BUILT-IN
   * `node:sqlite` binding loads and writes under the root Vitest project, whose
   * pool is `vmThreads`. If a pool or environment change ever took that away,
   * every test below would fail to import for a reason that has nothing to do
   * with the board, and this one fails first and says so.
   *
   * It deliberately does not touch `Board`: what proves the BOARD works in this
   * project is the ninety-odd tests that exercise it, not a probe of a
   * dependency in isolation.
   */
  it('has node:sqlite available in the root vitest project', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE probe (a TEXT)');
    db.prepare('INSERT INTO probe VALUES (?)').run('ok');
    expect(db.prepare('SELECT a FROM probe').get()).toEqual({ a: 'ok' });
    db.close();
  });
});

describe('schema', () => {
  it('creates itself on first open and is idempotent', () => {
    const board = boardFor('a');
    const version = board.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    // v3 is `issue_files`; v4 was the GPT token-budget poll, now a no-op step.
    expect(Number(version.value)).toBe(4);
    board.close();
    board.open();
    expect(board.db.prepare('SELECT COUNT(*) AS n FROM issues').get().n).toBe(0);
  });

  it('refuses to write over a newer schema instead of corrupting it', () => {
    const board = boardFor('a');
    board.db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    board.close();
    expect(() => new Board({ dir, identity: identityFor('a') }).open()).toThrow(/schema is v99/);
  });

  it('refuses to open a board that does not exist when told not to create one', () => {
    const missing = join(dir, 'nope');
    expect(() => new Board({ dir: missing }).open({ create: false })).toThrow(/no board at/);
  });
});

describe('issues', () => {
  it('assigns sequential ids and returns them ordered by priority', () => {
    const board = boardFor('a');
    const low = board.createIssue({ title: 'low', priority: 'low' });
    const critical = board.createIssue({ title: 'critical', priority: 'critical' });
    const high = board.createIssue({ title: 'high', priority: 'high' });
    expect([low.id, critical.id, high.id]).toEqual(['ph-1', 'ph-2', 'ph-3']);
    expect(board.listIssues().map((issue) => issue.id)).toEqual(['ph-2', 'ph-3', 'ph-1']);
  });

  it('keeps counting past ph-9, where a string maximum would start colliding', () => {
    const board = boardFor('a');
    // 'ph-9' sorts above 'ph-10' as TEXT, so an allocator built on MAX(id) hands
    // out ph-3 here and the insert fails on the primary key. An import of one
    // real handoff document creates fifty issues, so this is not a corner case.
    const ids = Array.from({ length: 14 }, (_, index) => board.createIssue({ title: `issue ${index}` }).id);
    expect(ids).toEqual(Array.from({ length: 14 }, (_, index) => `ph-${index + 1}`));
    expect(new Set(ids).size).toBe(14);
  });

  it('is idempotent on origin, so an import can be run twice', () => {
    const board = boardFor('a');
    const first = board.createIssue({ title: 'x', origin: 'HANDOFF.md#12' });
    const second = board.createIssue({ title: 'x', origin: 'HANDOFF.md#12' });
    expect(second).toEqual({ id: first.id, created: false, drift: false });
    expect(board.listIssues()).toHaveLength(1);
  });

  it('rejects an unknown priority or scope rather than storing them', () => {
    const board = boardFor('a');
    expect(() => board.createIssue({ title: 'x', priority: 'urgent' })).toThrow(/unknown priority/);
    expect(() => board.createIssue({ title: 'x', scope: 'ui' })).toThrow(/unknown scope/);
    expect(() => board.createIssue({ title: '  ' })).toThrow(/needs a title/);
  });

  it('records the files an item names as context, without taking the lock', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({
      title: 'handoff item',
      files: ['src/util/history-adapter.ts'],
      holdFiles: false,
    });
    expect(board.locksHeldBy('a')).toHaveLength(0);
    const events = board.events({ issue: id });
    // `file.reference`, not `lock.hold`. The old expectation was `lock.hold`
    // with `"held":false` in the payload: an event whose KIND said a hold
    // happened while its data said one had not, emitted once per imported item.
    // Fifty-four of those on a board where nothing is held is a log that has to
    // be read against its own kind names.
    expect(events.map((event) => event.kind)).toEqual(['issue.create', 'file.reference']);
    expect(events[1].data).toContain('"held":false');
    // And the association is queryable, which is the part that was missing.
    expect(board.issuesForPath('src/util/history-adapter.ts').map((issue) => issue.id)).toEqual([id]);
  });

  it('indexes the files an issue names whether or not it reserves them', () => {
    const board = boardFor('a');
    const reserved = board.createIssue({ title: 'with a lock', files: ['src/held.ts'] });
    const referenced = board.createIssue({ title: 'without a lock', files: ['src/named.ts'], holdFiles: false });
    const rows = board.db.prepare('SELECT issue_id, path FROM issue_files ORDER BY path').all();
    expect(rows).toEqual([
      { issue_id: reserved.id, path: 'src/held.ts' },
      { issue_id: referenced.id, path: 'src/named.ts' },
    ]);
  });

  it('filings an issue about a held file reports the holder instead of taking it', () => {
    const holder = boardFor('a');
    holder.holdFiles(['src/x.ts']);
    holder.close();
    const other = boardFor('b');
    const result = other.createIssue({ title: 'about src/x.ts', files: ['src/x.ts'] });
    expect(result.conflicts.map((conflict) => conflict.holder.agent_id)).toEqual(['a']);
    expect(other.locksHeldBy('b')).toHaveLength(0);
    other.close();
  });
});

/**
 * The index that makes "free" mean something.
 *
 * Every test here fails on the previous schema, and together they are the reason
 * the previous one existed: a board where `check` says `free` for every file
 * nobody has locked, including files that three agents are editing right now.
 */
describe('a file an open issue names is not a free file', () => {
  it('finds an issue that reserves nothing, which is what an import produces', () => {
    const a = boardFor('a');
    a.createIssue({
      title: 'the rail clips the flyout',
      files: ['src/components/SidebarLeft/SidebarLeft.tsx'],
      holdFiles: false,
    });
    a.close();

    // A second agent, asking the question the flag reads as: what is this file?
    const b = boardFor('b');
    expect(b.listIssues({ files: ['src/components/SidebarLeft/SidebarLeft.tsx'] })).toHaveLength(1);
    // It holds no lock, so `check` still says free — and now also says who.
    const report = b.checkPath('src/components/SidebarLeft/SidebarLeft.tsx');
    expect(report.free).toBe(true);
    expect(report.issues.map((issue) => issue.title)).toEqual(['the rail clips the flyout']);
  });

  it('answers the file question for somebody else, which the old query could not', () => {
    /**
     * `list --files` joined `file_locks` and required `f.agent_id = ?` — the
     * caller's own id. So it could only ever report the reader's own locks, and
     * a file that three other agents were working in came back empty, which is
     * indistinguishable from a file nobody cares about. The answer has to be
     * about the path, not about the reader.
     */
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'a is in the adapter', files: ['src/adapter.ts'] });
    a.close();

    const b = boardFor('b');
    expect(b.listIssues({ files: ['src/adapter.ts'] }).map((issue) => issue.id)).toEqual([id]);
    expect(b.listIssues({ files: ['src/nothing.ts'] })).toHaveLength(0);
  });

  it('normalises the path, because an absolute one is what a shell pastes', () => {
    const a = boardFor('a');
    a.createIssue({ title: 'named', files: ['src/x.ts'], holdFiles: false });
    a.close();
    const b = boardFor('b');
    expect(b.issuesForPath(join(b.identity.worktree, 'src/x.ts')).map((issue) => issue.title)).toEqual(['named']);
  });

  it('forgets a resolved issue, so check does not cry wolf on a fixed file', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'fixed', files: ['src/fixed.ts'], holdFiles: false });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.resolveIssue(id);
    a.close();
    const b = boardFor('b');
    expect(b.issuesForPath('src/fixed.ts')).toHaveLength(0);
  });

  it('names the claimant, so an unclaimed reference is distinguishable from a busy one', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'being worked', files: ['src/busy.ts'], holdFiles: false });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    const b = boardFor('b');
    expect(b.issuesForPath('src/busy.ts').map((issue) => issue.claimed_by)).toEqual(['a']);
  });

  it('rebuilds the index from the event log, so an existing board gains it on open', () => {
    /**
     * A board already on disk holds its file references in the `data` of its
     * `issue.create` events and nowhere else. The import cannot be re-run to
     * fix that — it is idempotent by `origin` and would file nothing — so the
     * migration has to read them back.
     */
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'imported', files: ['src/legacy.ts'], holdFiles: false });
    a.db.exec('DROP TABLE issue_files');
    a.db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('1', 'schema_version');
    a.close();

    const b = new Board({ dir, identity: identityFor('b'), now: () => clock }).open();
    // A v1 board walks the full migration chain and lands on v4.
    expect(Number(b.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value)).toBe(4);
    expect(b.issuesForPath('src/legacy.ts').map((issue) => issue.id)).toEqual([id]);
    b.close();
  });
});

describe('claims are exclusive and leased', () => {
  it('gives one agent the claim and refuses the other with the holder named', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'single writer' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();

    const b = boardFor('b');
    expect(() => b.claimIssue(id)).toThrow(/claimed by a/);
    try {
      b.claimIssue(id);
    } catch (error) {
      expect(error).toBeInstanceOf(BoardError);
      expect(error.code).toBe(3);
      expect(error.detail.holder.agent_id).toBe('a');
    }
    expect(b.getIssue(id).status).toBe('claimed');
    b.close();
  });

  it('renews for the holder instead of reporting a conflict', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'long job' });
    a.claimIssue(id, { leaseMs: 60_000 });
    advance(30_000);
    const renewed = a.claimIssue(id, { leaseMs: 60_000 });
    expect(renewed.renewed).toBe(true);
    expect(Date.parse(renewed.lease_until)).toBe(clock + 60_000);
  });

  it('returns an abandoned claim to the swarm when the lease runs out', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'agent died mid-task' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();

    advance(60_001);
    const b = boardFor('b');
    expect(b.liveClaimOrNull(id)).toBeNull();
    expect(b.readyIssues().map((issue) => issue.id)).toEqual([id]);
    b.claimIssue(id, { leaseMs: 60_000 });
    expect(b.liveClaimOrNull(id).agent_id).toBe('b');
    expect(b.events({ issue: id }).map((event) => event.kind)).toContain('claim.acquire');
    b.close();
  });

  it('keeps an unreadable claim lease live across claim and issue readers', () => {
    const a = boardFor('a');
    mkdirSync(a.identity.worktree, { recursive: true });
    const { id } = a.createIssue({ title: 'unreadable lease', files: ['src/lease.ts'], holdFiles: false });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.db.prepare('UPDATE claims SET lease_until = ? WHERE issue_id = ?').run('not-a-date', id);

    const b = boardFor('b');
    expect(b.liveClaimOrNull(id)?.agent_id).toBe('a');
    expect(b.readyIssues().map((issue) => issue.id)).not.toContain(id);
    expect(b.issuesForPath('src/lease.ts')[0]?.claimed_by).toBe('a');
    expect(b.listIssues({ claimedBy: 'a' }).map((issue) => issue.id)).toContain(id);
    expect(b.listIssues({ claimedBy: 'b' }).map((issue) => issue.id)).not.toContain(id);
    expect(b.status().expiredClaims).toBe(0);
    expect(b.health().claims.expired).toBe(0);
    expect(b.doctor()).toEqual([]);
    expect(b.unreadableLeaseDeadlines()).toEqual([
      {
        kind: 'unreadable-claim-deadline',
        issue: id,
        agent: 'a',
        worktree: a.identity.worktree,
        deadline: 'not-a-date',
      },
    ]);
    expect(() => b.claimIssue(id)).toThrow(/claimed by a/);
    expect(a.renewOwnClaims()).toEqual([id]);
    expect(
      Date.parse(a.db.prepare('SELECT lease_until FROM claims WHERE issue_id = ?').get(id).lease_until)
    ).toBeGreaterThan(clock);
    expect(b.unreadableLeaseDeadlines()).toEqual([]);
    b.close();
  });

  it('uses parsed deadline time when its text ordering disagrees with ISO UTC', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'different date parsers', files: ['src/parser.ts'], holdFiles: false });
    a.claimIssue(id, { leaseMs: 60_000 });
    const deadline = 'Thu, 01 Jan 1970 00:00:00 GMT';
    const now = a.iso();
    expect(Date.parse(deadline)).toBe(0);
    expect(Date.parse(deadline)).toBeLessThan(Date.parse(now));
    expect(a.db.prepare('SELECT ? > ? AS later').get(deadline, now).later).toBe(1);
    a.db.prepare('UPDATE claims SET lease_until = ? WHERE issue_id = ?').run(deadline, id);

    const b = boardFor('b');
    expect(b.liveClaimOrNull(id)).toBeNull();
    expect(b.issuesForPath('src/parser.ts')[0]?.claimed_by).toBeNull();
    expect(b.listIssues({ claimedBy: 'a' }).map((issue) => issue.id)).not.toContain(id);
    b.close();
  });

  it('records the takeover in the log, with both agents named', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'stolen' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    advance(60_001);
    const b = boardFor('b');
    b.claimIssue(id, { leaseMs: 60_000 });
    const steal = b.events({ issue: id }).find((event) => event.kind === 'claim.steal');
    expect(steal.message).toBe('took over from a (lease expired 2026-09-28T12:01:00.000Z)');
    expect(JSON.parse(steal.data)).toMatchObject({ previous_agent: 'a', forced: false });
    b.close();
  });

  it('refuses a closed issue, and names the states that can be claimed', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'done' });
    board.claimIssue(id, { leaseMs: 60_000 });
    board.resolveIssue(id);
    board.closeIssue(id, { agent: 'reviewer' });
    expect(() => board.claimIssue(id)).toThrow(/ph-\d+ is closed, not claimable/);
  });

  it('releases the claim and the locks it held together', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'releases' });
    board.claimIssue(id, { leaseMs: 60_000 });
    board.holdFiles(['src/y.ts'], { issueId: id });
    expect(board.locksHeldBy('a')).toHaveLength(1);
    board.releaseClaim(id);
    expect(board.getIssue(id).status).toBe('open');
    expect(board.locksHeldBy('a')).toHaveLength(0);
  });

  it("will not let one agent release another agent's claim", () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'not yours' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    const b = boardFor('b');
    expect(() => b.releaseClaim(id)).toThrow(/claimed by a/);
    expect(() => b.releaseClaim(id, { force: true })).not.toThrow();
    b.close();
  });

  it("preserves another agent's live issue locks during a forced claim release", () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'not yours' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.holdFiles(['src/held-by-a.ts'], { issueId: id, leaseMs: 60_000 });
    a.close();

    const b = boardFor('b');
    const result = b.releaseClaim(id, { force: true });
    expect(result.files_released).toEqual([]);
    expect(result.files_retained).toEqual([{ path: 'src/held-by-a.ts', agent_id: 'a' }]);
    expect(b.getIssue(id).status).toBe('open');
    expect(b.locksHeldBy('a').map((lock) => lock.path)).toEqual(['src/held-by-a.ts']);
    expect(b.locksFor(id).map(({ path, agent_id }) => ({ path, agent_id }))).toEqual([
      { path: 'src/held-by-a.ts', agent_id: 'a' },
    ]);
    b.close();
  });

  it('preserves all live issue locks when a forced release has no caller identity', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'unattributed forced release' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.holdFiles(['src/held-without-caller.ts'], { issueId: id, leaseMs: 60_000 });
    a.close();

    const unattributed = new Board({ dir, now: () => clock }).open();
    const result = unattributed.releaseClaim(id, { force: true });

    expect(result.files_retained).toEqual([{ path: 'src/held-without-caller.ts', agent_id: 'a' }]);
    expect(unattributed.checkPath('src/held-without-caller.ts').free).toBe(false);
    unattributed.close();
  });

  it('preserves a live contributor lock when the claim owner releases the issue', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'shared issue' });
    a.claimIssue(id, { leaseMs: 60_000 });
    const b = boardFor('b');
    b.holdFiles(['src/held-by-b.ts'], { issueId: id, leaseMs: 60_000 });

    const result = a.releaseClaim(id);
    expect(result.files_retained).toEqual([{ path: 'src/held-by-b.ts', agent_id: 'b' }]);
    expect(b.locksFor(id).map(({ path, agent_id }) => ({ path, agent_id }))).toEqual([
      { path: 'src/held-by-b.ts', agent_id: 'b' },
    ]);
    expect(b.checkPath('src/held-by-b.ts', { agent: 'someone-else' }).free).toBe(false);
    a.close();
    b.close();
  });

  it('preserves a live contributor lock when the claim owner reopens the issue', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'reopened with a contributor lock' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.holdFiles(['src/reopen-owner.ts'], { issueId: id, leaseMs: 60_000 });
    const b = boardFor('b');
    b.holdFiles(['src/reopen-contributor.ts'], { issueId: id, leaseMs: 60_000 });

    const result = a.reopenIssue(id);

    expect(result.files_released).toEqual(['src/reopen-owner.ts']);
    expect(result.files_retained).toEqual([{ path: 'src/reopen-contributor.ts', agent_id: 'b' }]);
    expect(b.checkPath('src/reopen-contributor.ts', { agent: 'someone-else' }).free).toBe(false);
    expect(a.readyIssues().map((entry) => entry.id)).toContain(id);
    a.close();
    b.close();
  });

  it('uses one transaction time for claim and lock checks when reopening', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'reopen with a near-expired contributor lock' });
    a.claimIssue(id, { leaseMs: 60_000 });
    const b = boardFor('b');
    b.holdFiles(['src/reopen-near-expiry.ts'], { issueId: id, leaseMs: 1 });
    const reopenAt = clock;
    let reads = 0;
    a.now = () => (reads++ === 0 ? reopenAt : reopenAt + 2);

    const result = a.reopenIssue(id);

    expect(result.files_retained).toEqual([{ path: 'src/reopen-near-expiry.ts', agent_id: 'b' }]);
    expect(b.checkPath('src/reopen-near-expiry.ts', { agent: 'someone-else', at: reopenAt }).free).toBe(false);
    a.close();
    b.close();
  });

  it('releases issue locks on reopen even when the claim is no longer live', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'reopened after its claim expired' });
    a.holdFiles(['src/reopen-unclaimed-owner.ts'], { issueId: id, leaseMs: 60_000 });

    const b = boardFor('b');
    b.holdFiles(['src/reopen-unclaimed-contributor.ts'], { issueId: id, leaseMs: 60_000 });

    const result = a.reopenIssue(id);

    expect(result.files_released).toEqual(['src/reopen-unclaimed-owner.ts']);
    expect(result.files_retained).toEqual([{ path: 'src/reopen-unclaimed-contributor.ts', agent_id: 'b' }]);
    expect(b.checkPath('src/reopen-unclaimed-contributor.ts', { agent: 'someone-else' }).free).toBe(false);
    a.close();
    b.close();
  });

  it("lets doctor release a dead claim without dropping another agent's live issue lock", () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'abandoned claim' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();

    const b = boardFor('b');
    ensureAgentWorktree('b');
    b.holdFiles(['src/held-by-b.ts'], { issueId: id, leaseMs: 60_000 });
    const findings = b.doctor();

    expect(findings.map((finding) => finding.issue)).toContain(id);
    expect(findings).toContainEqual(
      expect.objectContaining({
        issue: id,
        files_released: [],
        files_retained: [{ path: 'src/held-by-b.ts', agent_id: 'b' }],
      })
    );
    expect(b.getIssue(id).status).toBe('open');
    expect(b.locksFor(id).map(({ path, agent_id }) => ({ path, agent_id }))).toEqual([
      { path: 'src/held-by-b.ts', agent_id: 'b' },
    ]);
    b.close();
  });

  it('does not report a foreign live lock after doctor reclaims its dead worktree', () => {
    ensureAgentWorktree('a');
    ensureAgentWorktree('b');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'stale claim with dead contributor' });
    a.claimIssue(id, { leaseMs: 86_400_000 });
    const b = boardFor('b');
    b.holdFiles(['src/dead-contributor.ts'], { issueId: id, leaseMs: 86_400_000 });
    a.close();
    b.close();

    rmSync(join(dir, 'wt-a'), { recursive: true, force: true });
    rmSync(join(dir, 'wt-b'), { recursive: true, force: true });
    const doctor = boardFor('doctor');
    const findings = doctor.doctor();

    expect(findings.map((finding) => finding.kind)).toEqual(['dead-worktree', 'dead-worktree-lock']);
    expect(findings[0].files_retained).toEqual([]);
    expect(doctor.locksHeldBy('b')).toHaveLength(0);
    doctor.close();
  });

  it('reports a lock renewed while doctor is releasing its expired claim snapshot', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'claim expired while its file work continued' });
    const path = 'src/renewed-during-sweep.ts';
    a.claimIssue(id, { leaseMs: 1 });
    a.holdFiles([path], { issueId: id, leaseMs: 60_000 });
    advance(2);

    const releaseClaim = a.releaseClaim.bind(a);
    let renewed = false;
    a.releaseClaim = (issueId, options) => {
      if (!renewed) {
        renewed = true;
        a.holdFiles([path], { issueId, leaseMs: 60_000 });
      }
      return releaseClaim(issueId, options);
    };

    const findings = a.doctor();

    expect(renewed).toBe(true);
    expect(findings).toContainEqual(
      expect.objectContaining({
        issue: id,
        files_retained: [{ path, agent_id: 'a' }],
      })
    );
    expect(a.checkPath(path, { agent: 'b' }).free).toBe(false);
    a.close();
  });
});

describe('file locks make one-file-one-agent real', () => {
  it.skipIf(process.platform === 'win32')('preserves backslashes in POSIX worktree and file names', () => {
    const worktree = join(dir, 'repo\\name');
    mkdirSync(worktree);
    const file = join(worktree, 'src\\literal.ts');
    const board = new Board({
      dir: join(dir, 'shared-board'),
      identity: { agentId: 'a', worktree },
    }).open();

    try {
      expect(normalizePaths([file], { roots: [worktree] })).toEqual(['src\\literal.ts']);
      board.holdFiles([file]);
      expect(board.locksHeldBy('a').map(({ path }) => path)).toEqual(['src\\literal.ts']);
    } finally {
      board.close();
    }
  });

  it.skipIf(process.platform === 'win32')('uses one lock for an absolute symlink alias and its worktree path', () => {
    const worktree = join(dir, 'repo');
    const sourceDirectory = join(worktree, 'src');
    const aliasDirectory = join(dir, 'src-alias');
    mkdirSync(sourceDirectory, { recursive: true });
    symlinkSync(sourceDirectory, aliasDirectory, 'dir');
    identityFor('a').worktree = worktree;
    identityFor('b').worktree = worktree;

    const a = boardFor('a');
    const b = boardFor('b');
    try {
      a.holdFiles([join(aliasDirectory, 'not-created.ts')]);
      expect(a.locksHeldBy('a').map(({ path }) => path)).toEqual(['src/not-created.ts']);
      expect(b.checkPath('src/not-created.ts').free).toBe(false);
      expect(() => b.holdFiles(['src/not-created.ts'])).toThrow(/held by another agent/);
    } finally {
      a.close();
      b.close();
    }
  });

  it('refuses a path another live agent holds, naming the holder', () => {
    const a = boardFor('a');
    a.holdFiles(['src/contexts/StoreContext.tsx']);
    a.close();
    const b = boardFor('b');
    try {
      b.holdFiles(['src/contexts/StoreContext.tsx']);
      throw new Error('should not have been granted');
    } catch (error) {
      expect(error.code).toBe(4);
      expect(error.message).toMatch(/src\/contexts\/StoreContext.tsx \(a\)/);
    }
    b.close();
  });

  it("does not force-unlock another agent's live file", () => {
    const a = boardFor('a');
    a.holdFiles(['src/held-by-a.ts'], { leaseMs: 60_000 });
    a.close();

    const b = boardFor('b');
    const result = b.releaseFiles(['src/held-by-a.ts'], { force: true });
    expect(result).toEqual({ released: [], blocked: [{ path: 'src/held-by-a.ts', agent_id: 'a' }] });
    expect(b.checkPath('src/held-by-a.ts').free).toBe(false);
    b.close();
  });

  it("allows force-unlock of another agent's expired file lease", () => {
    const a = boardFor('a');
    a.holdFiles(['src/expired-forced.ts'], { leaseMs: 60_000 });
    a.close();
    advance(60_001);

    const b = boardFor('b');
    expect(b.releaseFiles(['src/expired-forced.ts'], { force: true })).toEqual({
      released: ['src/expired-forced.ts'],
      blocked: [],
    });
    expect(b.checkPath('src/expired-forced.ts').free).toBe(true);
    b.close();
  });

  it('keeps a file lock with an unreadable expiry live instead of granting it twice', () => {
    const a = boardFor('a');
    mkdirSync(a.identity.worktree, { recursive: true });
    a.holdFiles(['src/unreadable-lock.ts'], { leaseMs: 60_000 });
    a.db
      .prepare('UPDATE file_locks SET expires_at = ? WHERE path = ? AND agent_id = ?')
      .run('not-a-date', 'src/unreadable-lock.ts', 'a');

    const b = boardFor('b');
    expect(b.liveLocks().map((lock) => lock.path)).toContain('src/unreadable-lock.ts');
    expect(b.checkPath('src/unreadable-lock.ts').free).toBe(false);
    expect(b.releaseFiles(['src/unreadable-lock.ts'], { force: true })).toEqual({
      released: [],
      blocked: [{ path: 'src/unreadable-lock.ts', agent_id: 'a' }],
    });
    expect(b.doctor()).toEqual([]);
    expect(b.unreadableLeaseDeadlines()).toEqual([
      {
        kind: 'unreadable-lock-deadline',
        path: 'src/unreadable-lock.ts',
        agent: 'a',
        worktree: a.identity.worktree,
        deadline: 'not-a-date',
      },
    ]);
    expect(() => b.holdFiles(['src/unreadable-lock.ts'])).toThrow(/held by another agent/);
    expect(a.renewOwnLocks()).toEqual(['src/unreadable-lock.ts']);
    expect(
      Date.parse(
        a.db.prepare('SELECT expires_at FROM file_locks WHERE path = ?').get('src/unreadable-lock.ts').expires_at
      )
    ).toBeGreaterThan(clock);
    expect(b.unreadableLeaseDeadlines()).toEqual([]);
    b.close();
  });

  it('refuses a whole batch atomically, so a failed claim holds nothing', () => {
    const a = boardFor('a');
    a.holdFiles(['src/held.ts']);
    a.close();
    const b = boardFor('b');
    expect(() => b.holdFiles(['src/free.ts', 'src/held.ts'])).toThrow(/held by another agent/);
    expect(b.locksHeldBy('b')).toHaveLength(0);
    b.close();
  });

  it('lets the same agent re-take its own lock, extending the lease', () => {
    const board = boardFor('a');
    board.holdFiles(['src/self.ts'], { leaseMs: 60_000 });
    advance(30_000);
    board.holdFiles(['src/self.ts'], { leaseMs: 60_000 });
    const lock = board.locksHeldBy('a')[0];
    expect(lock.path).toBe('src/self.ts');
    expect(Date.parse(lock.expires_at)).toBe(clock + 60_000);
  });

  it('frees a path when its lease expires, without anybody releasing it', () => {
    const a = boardFor('a');
    a.holdFiles(['src/expiring.ts'], { leaseMs: 60_000 });
    a.close();
    advance(60_001);
    const b = boardFor('b');
    expect(b.checkPath('src/expiring.ts').free).toBe(true);
    expect(() => b.holdFiles(['src/expiring.ts'])).not.toThrow();
    b.close();
  });

  it('reports a path you hold yourself as free, because it is your lock', () => {
    const board = boardFor('a');
    board.holdFiles(['src/mine.ts']);
    expect(board.checkPath('src/mine.ts').free).toBe(true);
  });

  it('records a refusal in the log, which a rolled-back transaction cannot', () => {
    const a = boardFor('a');
    a.holdFiles(['src/taken.ts']);
    a.close();
    const b = boardFor('b');
    expect(() => b.holdFiles(['src/taken.ts'])).toThrow();
    // The denial is written inside the transaction that then rolls back, so the
    // log used to show no contention at all — losing the one event that tells
    // the swarm a file is busy.
    const denial = b.events({ since: 0, kind: 'lock.deny' });
    expect(denial).toHaveLength(1);
    expect(denial[0].path).toBe('src/taken.ts');
    expect(denial[0].message).toBe('refused, held by a');
    b.close();
  });

  it('makes the same file one lock across two REAL worktrees', async () => {
    /**
     * Two spellings in the same worktree proved only that `./x` and `x` are one
     * path. What has to hold is that `src/a.ts` in one worktree and the absolute
     * path to that same file in another are ONE lock — and the second worktree
     * has to be able to learn about the first without either of them having
     * spoken to the board yet.
     */
    const repo = join(dir, 'repo');
    const sibling = join(dir, 'sibling');
    mkdirSync(repo);
    execFileSync('git', ['init', '--quiet'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test Agent'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '--quiet', sibling, '-b', 'sibling'], { cwd: repo });

    const a = new Board({ dir: join(dir, 'shared'), identity: { agentId: 'A', worktree: repo } }).open();
    // A holds the sibling's file by ABSOLUTE path, having never met B.
    a.holdFiles([`${sibling}/src/a.ts`]);
    expect(a.locksHeldBy('A').map((lock) => lock.path)).toEqual(['src/a.ts']);

    const b = new Board({ dir: join(dir, 'shared'), identity: { agentId: 'B', worktree: sibling } }).open();
    // B checks it relatively, on a board that has never seen B or a run from it.
    expect(b.checkPath('src/a.ts').free).toBe(false);
    expect(() => b.holdFiles(['src/a.ts'])).toThrow(/held by another agent/);
    a.close();
    b.close();
  }, 180_000);

  it('normalizes paths so the same file from two spellings is one lock', () => {
    const board = boardFor('a');
    board.holdFiles(['./src/util/draw.ts', 'src/util/draw.ts']);
    expect(board.locksHeldBy('a').map((lock) => lock.path)).toEqual(['src/util/draw.ts']);
  });

  it('strips the worktree prefix, so an absolute path is the same lock', () => {
    const a = boardFor('a');
    a.holdFiles([`${a.identity.worktree}/src/util/draw.ts`]);
    a.close();
    const b = boardFor('b');
    // Two worktrees, two absolute prefixes, one file: the lock has to collide
    // or the whole rule is off for anyone who passes an absolute path.
    expect(b.checkPath('src/util/draw.ts').holders.map((holder) => holder.agent_id)).toEqual(['a']);
    expect(b.locksHeldBy('a').map((lock) => lock.path)).toEqual(['src/util/draw.ts']);
    b.close();
  });

  it('uses actual path casing on case-insensitive volumes', () => {
    const a = boardFor('a');
    const root = a.identity.worktree;
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'Draw.ts'), '');
    const caseInsensitive = existsSync(join(root, 'src', 'draw.ts'));
    a.touchAgent();
    a.holdFiles(['src/draw.ts']);
    expect(a.locksHeldBy('a').map((lock) => lock.path)).toEqual([caseInsensitive ? 'src/Draw.ts' : 'src/draw.ts']);

    const b = boardFor('b');
    b.touchAgent();
    expect(b.checkPath('src/Draw.ts').free).toBe(!caseInsensitive);
    // This absolute path names the exact lowercase entry that agent a locked.
    expect(b.checkPath(`${root}/src/draw.ts`).free).toBe(false);
  });

  it('reports your own lease as heldByYou, so your lock is not indistinguishable from a free file', () => {
    // Removing `heldByYou` from the return left this suite green. It has no
    // in-repo consumer yet, which is exactly why nothing noticed — and it is the
    // half of the answer that separates "the board has never heard of this file"
    // from "this file is yours, on a lease", on the command AGENTS.md makes every
    // agent run before every edit.
    const a = boardFor('a');
    a.holdFiles(['src/mine.ts']);
    const mine = a.checkPath('src/mine.ts', { agent: 'a' });
    expect(mine.free).toBe(true);
    expect(mine.holders).toEqual([]);
    expect(mine.heldByYou.map((lock) => lock.agent_id)).toEqual(['a']);
    // And the peer's view of the same file is a holder, with no `heldByYou` of its own.
    const theirs = boardFor('b').checkPath('src/mine.ts', { agent: 'b' });
    expect(theirs.free).toBe(false);
    expect(theirs.holders.map((holder) => holder.agent_id)).toEqual(['a']);
    expect(theirs.heldByYou).toEqual([]);
  });

  it("carries issues on every one of checkPath's returns, including the ones that answer without a query", () => {
    // db.mjs states this as a contract — a consumer reading `.issues` must never
    // have to guard for the key being absent — and dropping `issues: []` from two
    // of the three early returns left the suite green. The CLI's own guard
    // (`entry.issues && entry.issues.length`) is what has been hiding it: the
    // contract is about consumers that are NOT the CLI.
    const board = boardFor('a');
    board.createIssue({ title: 'named', files: ['src/named.ts'], holdFiles: false });

    // The three early returns, in the shapes db.mjs gives them.
    expect(board.checkPath('')).toMatchObject({ issues: [], nothing: true });
    expect(board.checkPath('/elsewhere/outside.ts')).toMatchObject({ issues: [], outside: true });
    expect(board.checkPath('../../escape.ts')).toMatchObject({ issues: [], outside: true });
    // A path that normalises to nothing queryable is the fourth return.
    expect(board.checkPath('src/named.ts').issues.map((issue) => issue.id).length).toBe(1);
    // And a genuinely free file, with no issue naming it, reports the key as empty
    // rather than absent — a `[]`, so `.length` is safe on every branch.
    expect(board.checkPath('src/free.ts')).toMatchObject({ free: true, issues: [] });
  });

  it('hides an expired lock from everything that renders it, not just from a conflict check', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'lock outlives its lease' });
    // The claim outlives the lock, so the ONLY thing that can empty this list
    // later is the lock's own lease. With both leases equal, the assertion
    // would pass for the wrong reason and then stop passing for a good one.
    a.claimIssue(id, { leaseMs: 600_000 });
    a.holdFiles(['src/ghost.ts'], { issueId: id, leaseMs: 60_000 });
    expect(a.locksFor(id)).toHaveLength(1);
    expect(a.listIssues({ files: ['src/ghost.ts'], claimedBy: 'a' })).toHaveLength(1);
    advance(60_001);
    // `swarm show` and the FILES column of `swarm ready` read locksFor, and used
    // to advertise a lease that had already run out while `swarm check`, in the
    // same breath, called the file free.
    expect(a.liveClaimOrNull(id)).not.toBeNull();
    expect(a.locksFor(id)).toHaveLength(0);
    expect(a.status().locks).toHaveLength(0);
    expect(a.checkPath('src/ghost.ts', { agent: 'b' }).free).toBe(true);
    // The REFERENCE survives the lease, and that is the whole point of keeping
    // the two apart: this issue is still about `src/ghost.ts` and the board still
    // has to be able to say so. A query that went away with the lease was
    // answering "who is in this file right now" through a flag that reads as
    // "what is this file".
    expect(a.listIssues({ files: ['src/ghost.ts'] }).map((issue) => issue.id)).toEqual([id]);
    a.close();
  });

  it('does not list an issue under --claimed-by once its claim has expired', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'lease ran out' });
    a.claimIssue(id, { leaseMs: 60_000 });
    expect(a.listIssues({ claimedBy: 'a' }).map((issue) => issue.id)).toEqual([id]);
    advance(60_001);
    expect(a.listIssues({ claimedBy: 'a' })).toHaveLength(0);
  });

  it('checks an absolute path against a lock stored relative, and the reverse', () => {
    const a = boardFor('a');
    // `touchAgent` is what the CLI does on every invocation, and it is what
    // teaches the board that `<dir>/wt-a` is a worktree of this repository.
    a.touchAgent();
    a.holdFiles(['src/x.ts']);
    a.close();
    const b = boardFor('b');
    b.touchAgent();
    // `swarm check` is the gate a shell branches on, so a pasted absolute path
    // has to hit the same lock the hold stored in relative form. Normalising
    // only on the write side made this report a held file as FREE.
    expect(b.checkPath('src/x.ts').free).toBe(false);
    // From B's OWN worktree…
    expect(b.checkPath(`${b.identity.worktree}/src/x.ts`).free).toBe(false);
    // …and from A's, which B only knows about because the board saw A in it.
    expect(b.checkPath(`${a.identity.worktree}/src/x.ts`).holders[0].agent_id).toBe('a');
    expect(b.checkPath(`${a.identity.worktree}/src/x.ts`).free).toBe(false);
    b.close();
  });

  it('refuses a path outside every worktree, in both commands that take one', () => {
    const a = boardFor('a');
    const outside = `${a.identity.worktree}-two/src/x.ts`;
    // Not locked, and not reported free either. A path the board cannot compare
    // with any lock is not a free file — it is a path this board does not cover,
    // and saying `free` there is how a shell gates on the wrong answer.
    expect(() => a.holdFiles([outside])).toThrow(/not inside this repository/);
    const report = a.checkPath(outside);
    expect(report.free).toBe(false);
    expect(report.outside).toBe(true);
    // A directory whose name merely STARTS with a worktree's is not that
    // worktree, and the separator is what says so.
    expect(a.locksHeldBy('a')).toHaveLength(0);
  });
  it('refuses a path that is nothing but the worktree, rather than locking nothing', () => {
    const a = boardFor('a');
    // The prefix strips to the empty string, and a lock on "" is a lock on a
    // file no agent can name.
    // The refusal now names WHY: a worktree root is not a file in it, and the
    // reason is more use to a caller than "no file paths".
    expect(() => a.holdFiles([`${a.identity.worktree}/`])).toThrow(/not inside this repository/);
    expect(a.locksHeldBy('a')).toHaveLength(0);
    a.close();
  });

  it('keeps a file held for an UNCLAIMED issue, which is the normal case', () => {
    /**
     * The invariant B1 was about, at the layer it actually failed. The first fix
     * counted pairings with a LIVE CLAIM, so `swarm hold src/x.ts --issue ph-2`
     * — reserving a file for work not yet started, the documented workflow —
     * did not count, and `release ph-1` freed a file the agent was in. Silent,
     * in normal use, with no error anywhere.
     */
    const a = boardFor('a');
    const first = a.createIssue({ title: 'first' });
    const second = a.createIssue({ title: 'not claimed yet' });
    a.claimIssue(first.id, { leaseMs: 600_000 });
    a.holdFiles(['src/x.ts'], { issueId: first.id });
    a.holdFiles(['src/x.ts'], { issueId: second.id });

    a.releaseClaim(first.id);
    expect(a.checkPath('src/x.ts', { agent: 'rival' }).free).toBe(false);
    // And it is freed once the last issue that named it is CLOSED, because a
    // closed issue is the one state in which nobody is editing its files.
    a.releaseClaim(second.id);
    expect(a.checkPath('src/x.ts', { agent: 'rival' }).free).toBe(false);
    a.claimIssue(second.id, { leaseMs: 600_000 });
    a.resolveIssue(second.id);
    a.closeIssue(second.id, { agent: 'verifier' });
    expect(a.checkPath('src/x.ts', { agent: 'rival' }).free).toBe(true);
  });

  it('finds a held file through a path that walks out and back', () => {
    const a = boardFor('a');
    a.holdFiles(['src/held.ts']);
    a.close();
    const b = boardFor('b');
    // `src/../src/held.ts` is the same file, and it used to answer FREE: the one
    // answer this board must never get wrong, from a spelling an agent's own
    // tooling produces.
    for (const spelling of ['src/../src/held.ts', './src/../src/held.ts', 'src/./held.ts']) {
      expect(b.checkPath(spelling).free, spelling).toBe(false);
    }
    expect(() => b.holdFiles(['src/../src/held.ts'])).toThrow(/held by another agent/);
    b.close();
  });

  it('does not truncate `list`, the command an agent greps to ask if work is filed', () => {
    const board = boardFor('a');
    for (let index = 0; index < 240; index += 1) board.createIssue({ title: `issue ${index}` });
    // 240 issues and a 200-row answer: a false negative here files a DUPLICATE of
    // work already tracked, and nothing tells the reader the list was cut.
    expect(board.listIssues()).toHaveLength(240);
  });

  it('refuses a path that climbs out of the repository, in both commands', () => {
    const a = boardFor('a');
    // `../../etc/passwd` names a real file, and a lock on it collides with
    // nothing this board tracks — so it is refused rather than stored, and
    // `check` says the same thing `hold` does instead of answering "free".
    for (const escape of ['../../etc/passwd', '../outside.ts', '/etc/hosts']) {
      expect(() => a.holdFiles([escape]), escape).toThrow(/not inside this repository/);
      const report = a.checkPath(escape);
      expect(report.free, escape).toBe(false);
      expect(report.outside, escape).toBe(true);
    }
    expect(a.locksHeldBy('a')).toHaveLength(0);
  });

  it('lets two issues of ONE agent share a file, and keeps it when one is released', () => {
    /**
     * The blocker. A lock used to carry the issue that took it, so "release the
     * locks of issue X" freed the file for an agent still working it on issue Y
     * — and the next agent to ask was told, truthfully, that nobody had it.
     */
    const a = boardFor('a');
    const first = a.createIssue({ title: 'first' });
    const second = a.createIssue({ title: 'second' });
    a.claimIssue(first.id, { leaseMs: 600_000 });
    a.holdFiles(['src/shared.ts'], { issueId: first.id });
    a.claimIssue(second.id, { leaseMs: 600_000 });
    a.holdFiles(['src/shared.ts'], { issueId: second.id });
    // ONE lock, TWO pairings: the lock outlives any single issue.
    expect(a.locksHeldBy('a').filter((lock) => lock.path === 'src/shared.ts')).toHaveLength(1);
    expect(a.locksFor(first.id).map((lock) => lock.path)).toEqual(['src/shared.ts']);
    expect(a.locksFor(second.id).map((lock) => lock.path)).toEqual(['src/shared.ts']);

    a.releaseClaim(first.id);
    // The file is still in use, by the second issue, so it is STILL HELD.
    expect(a.checkPath('src/shared.ts', { agent: 'someone-else' }).free).toBe(false);
    a.close();
    const b = boardFor('b');
    expect(b.checkPath('src/shared.ts').free).toBe(false);
    expect(() => b.holdFiles(['src/shared.ts'])).toThrow(/held by another agent/);
    b.close();
  });

  it('frees a file once the LAST issue using it is released', () => {
    const a = boardFor('a');
    const first = a.createIssue({ title: 'first' });
    const second = a.createIssue({ title: 'second' });
    a.claimIssue(first.id, { leaseMs: 600_000 });
    a.holdFiles(['src/last.ts'], { issueId: first.id });
    a.claimIssue(second.id, { leaseMs: 600_000 });
    a.holdFiles(['src/last.ts'], { issueId: second.id });
    a.releaseClaim(first.id);
    expect(a.checkPath('src/last.ts', { agent: 'x' }).free).toBe(false);
    a.releaseClaim(second.id);
    expect(a.checkPath('src/last.ts', { agent: 'x' }).free).toBe(true);
  });

  it('frees the files a reopened issue was holding', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'reopened with a file' });
    a.claimIssue(id, { leaseMs: 600_000 });
    a.holdFiles(['src/reopen.ts'], { issueId: id });
    // Reopening left the lock live for the rest of the lease while advertising
    // the issue as ready, so the next agent took it and was then refused its
    // own file by the agent who reopened it.
    a.reopenIssue(id);
    expect(a.checkPath('src/reopen.ts', { agent: 'x' }).free).toBe(true);
    expect(a.readyIssues().map((issue) => issue.id)).toEqual([id]);
  });

  it('never caps the numbers it reports, however large the board gets', () => {
    const board = boardFor('a');
    for (let index = 0; index < 260; index += 1) board.createIssue({ title: `issue ${index}` });
    // 260 issues, and the counts said 200 with no indication of a cap: a
    // truncated list is merely short, a truncated COUNT is wrong.
    expect(board.status().counts.open).toBe(260);
    expect(board.readyIssues()).toHaveLength(260);
    expect(board.listIssues({ limit: 500 })).toHaveLength(260);
  });

  it('records drift when a document renumbers an item under a known origin', () => {
    const board = boardFor('a');
    const first = board.createIssue({ title: 'Alpha defect', origin: 'HANDOFF.md#2' });
    // Same origin, different defect: the document's item 2 was renumbered, or
    // re-titled, or replaced. The board must not silently keep the old title.
    const again = board.createIssue({ title: 'Newly inserted defect', origin: 'HANDOFF.md#2' });
    expect(again).toMatchObject({ id: first.id, created: false, drift: true });
    expect(board.getIssue(first.id).title).toBe('Alpha defect');
    const drift = board.events({ kind: 'origin.drift' });
    expect(drift).toHaveLength(1);
    expect(drift[0].message).toContain('Newly inserted defect');
    expect(JSON.parse(drift[0].data)).toMatchObject({ origin: 'HANDOFF.md#2' });
  });

  it('reports no drift when the same origin arrives with the same title', () => {
    const board = boardFor('a');
    const first = board.createIssue({ title: 'Stable', origin: 'HANDOFF.md#7' });
    expect(board.createIssue({ title: 'Stable', origin: 'HANDOFF.md#7' })).toEqual({
      id: first.id,
      created: false,
      drift: false,
    });
    expect(board.events({ kind: 'origin.drift' })).toHaveLength(0);
  });
});

describe('the resolution lifecycle separates a fix from its verification', () => {
  it('needs a claim before a resolve, and names the claim holder if it is not yours', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'needs a claim' });
    const b = boardFor('b');
    expect(() => b.resolveIssue(id)).toThrow(/not claimed/);
    a.claimIssue(id, { leaseMs: 60_000 });
    expect(() => b.resolveIssue(id)).toThrow(/claimed by a/);
    a.resolveIssue(id);
    expect(a.getIssue(id).status).toBe('resolved');
    a.close();
    b.close();
  });

  it('refuses to let the agent that resolved an issue also close it', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'self-verified' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.resolveIssue(id);
    try {
      a.closeIssue(id);
      throw new Error('should not have closed');
    } catch (error) {
      expect(error.code).toBe(5);
      expect(error.message).toMatch(/verification is somebody else's/);
    }
    expect(a.getIssue(id).status).toBe('resolved');
  });

  it('has no way to name a verifier that is not the agent running the command', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'named verifier' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.resolveIssue(id);
    // The parameter that made the rule one flag wide: a caller could hand in the
    // name of an agent that was not in the room and close its own work. The
    // assertion is that it no longer changes anything, not that it is absent
    // from the signature.
    expect(() => a.closeIssue(id, { verifiedBy: 'some-other-agent' })).toThrow(/cannot also verify it/);
    a.close();
  });

  it('closes when a different agent verifies, and records who', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'verified by a review' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.resolveIssue(id);
    const b = boardFor('b');
    const result = b.closeIssue(id);
    expect(result.status).toBe('closed');
    expect(b.getIssue(id).verified_by).toBe('b');
    expect(b.events({ issue: id }).at(-1).kind).toBe('issue.close');
    a.close();
    b.close();
  });

  it('reopens a closed issue back to open, dropping its claim', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'regression' });
    board.claimIssue(id, { leaseMs: 60_000 });
    board.resolveIssue(id);
    board.closeIssue(id, { agent: 'reviewer' });
    board.reopenIssue(id, { reason: 'it came back' });
    const issue = board.getIssue(id);
    expect(issue.status).toBe('open');
    expect(issue.resolver).toBeNull();
    expect(board.liveClaimOrNull(id)).toBeNull();
  });

  it('requires a reason to defer, so a parked issue says why', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'blocked on a decision' });
    expect(() => board.deferIssue(id)).toThrow(/needs a reason/);
    board.deferIssue(id, { reason: 'waiting on the operator', until: '2026-10-01' });
    expect(board.getIssue(id).status).toBe('deferred');
    expect(board.getIssue(id).defer_reason).toBe('waiting on the operator');
  });
});

describe('dependencies decide what is ready', () => {
  it('hides an issue behind an unclosed dependency and offers it after', () => {
    const board = boardFor('a');
    const first = board.createIssue({ title: 'first' });
    const second = board.createIssue({ title: 'second', deps: [first.id] });
    expect(board.readyIssues().map((issue) => issue.id)).toEqual([first.id]);
    expect(board.blockedIssues().map((issue) => issue.id)).toEqual([second.id]);

    board.claimIssue(first.id, { leaseMs: 60_000 });
    board.resolveIssue(first.id);
    expect(board.readyIssues().map((issue) => issue.id)).toEqual([second.id]);
  });

  it('refuses a dependency on itself and on an issue that does not exist', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'self-referential' });
    expect(() => board.addDep(id, id)).toThrow(/cannot depend on itself/);
    expect(() => board.addDep(id, 'ph-999')).toThrow(/no such issue/);
  });
});

describe('deferrals decide what is ready', () => {
  it('keeps indefinite and future deferrals out until the deadline arrives', () => {
    const board = boardFor('a');
    const indefinite = board.createIssue({ title: 'waiting indefinitely' });
    const scheduled = board.createIssue({ title: 'waiting until later' });

    board.deferIssue(indefinite.id, { reason: 'superseded by a document' });
    board.deferIssue(scheduled.id, {
      reason: 'waiting for the deadline',
      until: new Date(clock + 60_000).toISOString(),
    });

    expect(board.readyIssues().map((issue) => issue.id)).toEqual([]);
    advance(59_999);
    expect(board.readyIssues().map((issue) => issue.id)).toEqual([]);
    advance(1);
    expect(board.readyIssues().map((issue) => issue.id)).toEqual([scheduled.id]);
  });

  it('rejects an invalid deferral deadline', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'invalid deadline' });

    expect(() => board.deferIssue(id, { reason: 'waiting', until: 'not-a-date' })).toThrow(
      /deadline must be a valid date/
    );
  });
});

describe('doctor reclaims what dead agents left', () => {
  it('uses one supplied timestamp to evaluate claims and locks', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'claim and lock expire together' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.holdFiles(['src/same-scan-deadline.ts'], { issueId: id, leaseMs: 60_000 });
    a.close();

    const b = boardFor('b');
    const candidates = b.doctor({ at: clock + 60_001, dryRun: true });

    expect(candidates.map(({ kind }) => kind)).toEqual(['expired-lease', 'expired-lock']);
    expect(b.db.prepare('SELECT released_at FROM claims WHERE issue_id = ?').get(id).released_at).toBeNull();
    expect(
      b.db
        .prepare('SELECT released_at FROM file_locks WHERE path = ? AND agent_id = ?')
        .get('src/same-scan-deadline.ts', 'a').released_at
    ).toBeNull();
  });

  it('does not release a claim or paired lock renewed after the scan', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'active again during sweep' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.holdFiles(['src/renewed-during-sweep.ts'], { issueId: id, leaseMs: 60_000 });
    advance(60_001);

    const b = boardFor('b');
    const releaseClaim = b.releaseClaim.bind(b);
    const releaseFiles = b.releaseFiles.bind(b);
    vi.spyOn(b, 'releaseClaim').mockImplementation((issue, options) => {
      a.autoSweep();
      return releaseClaim(issue, options);
    });
    vi.spyOn(b, 'releaseFiles').mockImplementation((paths, options) => {
      a.autoSweep();
      return releaseFiles(paths, options);
    });

    expect(b.doctor()).toEqual([]);
    const claim = b.db.prepare('SELECT lease_until, released_at FROM claims WHERE issue_id = ?').get(id);
    const lock = b.db
      .prepare('SELECT expires_at, released_at FROM file_locks WHERE path = ? AND agent_id = ?')
      .get('src/renewed-during-sweep.ts', 'a');
    expect(claim.released_at).toBeNull();
    expect(Date.parse(claim.lease_until)).toBeGreaterThan(clock);
    expect(lock.released_at).toBeNull();
    expect(Date.parse(lock.expires_at)).toBeGreaterThan(clock);
    expect(b.events({ kind: 'doctor.run' })).toHaveLength(0);
  });

  it('does not cascade an expired claim into an independently live file lock', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'claim and file lock have separate leases' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.holdFiles(['src/longer-file-lease.ts'], { issueId: id, leaseMs: 120_000 });
    advance(60_001);

    const b = boardFor('b');
    expect(b.doctor().map((finding) => finding.issue)).toEqual([id]);
    expect(b.db.prepare('SELECT released_at FROM claims WHERE issue_id = ?').get(id).released_at).not.toBeNull();
    const lock = b.db
      .prepare('SELECT expires_at, released_at FROM file_locks WHERE path = ? AND agent_id = ?')
      .get('src/longer-file-lease.ts', 'a');
    expect(lock.released_at).toBeNull();
    expect(Date.parse(lock.expires_at)).toBeGreaterThan(clock);
    expect(b.liveLocks().map((entry) => entry.path)).toContain('src/longer-file-lease.ts');
    expect(b.db.prepare('SELECT issue_id FROM issue_locks WHERE path = ?').get('src/longer-file-lease.ts')).toEqual({
      issue_id: id,
    });
  });

  it('does not release a standalone lock renewed after the scan', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    a.holdFiles(['src/standalone-renewed-during-sweep.ts'], { leaseMs: 60_000 });
    advance(60_001);

    const b = boardFor('b');
    const releaseFiles = b.releaseFiles.bind(b);
    vi.spyOn(b, 'releaseFiles').mockImplementation((paths, options) => {
      expect(a.renewOwnLocks()).toEqual(['src/standalone-renewed-during-sweep.ts']);
      return releaseFiles(paths, options);
    });

    expect(b.doctor()).toEqual([]);
    const lock = b.db
      .prepare('SELECT expires_at, released_at FROM file_locks WHERE path = ? AND agent_id = ?')
      .get('src/standalone-renewed-during-sweep.ts', 'a');
    expect(lock.released_at).toBeNull();
    expect(Date.parse(lock.expires_at)).toBeGreaterThan(clock);
    expect(b.events({ kind: 'doctor.run' })).toHaveLength(0);
  });

  it('preserves a renewed file lock when its expired claim is swept', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'claim expired while file use continued' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.holdFiles(['src/lock-renewed-after-claim-scan.ts'], { issueId: id, leaseMs: 60_000 });
    advance(60_001);

    const b = boardFor('b');
    const releaseClaim = b.releaseClaim.bind(b);
    vi.spyOn(b, 'releaseClaim').mockImplementation((issue, options) => {
      expect(a.renewOwnLocks()).toEqual(['src/lock-renewed-after-claim-scan.ts']);
      return releaseClaim(issue, options);
    });

    expect(b.doctor().map((finding) => finding.issue)).toEqual([id]);
    expect(b.db.prepare('SELECT released_at FROM claims WHERE issue_id = ?').get(id).released_at).not.toBeNull();
    const lock = b.db
      .prepare('SELECT expires_at, released_at FROM file_locks WHERE path = ? AND agent_id = ?')
      .get('src/lock-renewed-after-claim-scan.ts', 'a');
    expect(lock.released_at).toBeNull();
    expect(Date.parse(lock.expires_at)).toBeGreaterThan(clock);
    expect(
      b.db.prepare('SELECT issue_id FROM issue_locks WHERE path = ?').get('src/lock-renewed-after-claim-scan.ts')
    ).toEqual({ issue_id: id });
    expect(b.events({ kind: 'doctor.run' })).toHaveLength(1);
  });

  it('keeps a new claim pairing created after the sweep snapshot', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'lock paired during sweep' });
    a.claimIssue(id, { leaseMs: 60_000 });
    advance(60_001);

    const b = boardFor('b');
    const releaseClaim = b.releaseClaim.bind(b);
    vi.spyOn(b, 'releaseClaim').mockImplementation((issue, options) => {
      a.holdFiles(['src/new-pairing-during-sweep.ts'], { issueId: id, leaseMs: 120_000 });
      return releaseClaim(issue, options);
    });

    expect(b.doctor().map((finding) => finding.issue)).toEqual([id]);
    expect(b.liveLocks().map((lock) => lock.path)).toContain('src/new-pairing-during-sweep.ts');
    expect(
      b.db.prepare('SELECT issue_id FROM issue_locks WHERE path = ?').get('src/new-pairing-during-sweep.ts')
    ).toEqual({ issue_id: id });
  });

  it('reclaims a dead worktree standalone lock even when that agent has a dead claim', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'claim and unrelated standalone hold' });
    a.claimIssue(id, { leaseMs: 86_400_000 });
    a.holdFiles(['src/standalone-next-to-dead-claim.ts'], { leaseMs: 86_400_000 });
    a.close();

    const b = boardFor('b');
    expect(b.doctor().map((finding) => finding.kind)).toEqual(['dead-worktree', 'dead-worktree-lock']);
    expect(b.locksHeldBy('a')).toHaveLength(0);
  });

  it('releases a claim held from a worktree that no longer exists', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'worktree deleted mid-task' });
    a.claimIssue(id, { leaseMs: 86_400_000 });
    a.holdFiles(['src/orphan.ts'], { issueId: id, leaseMs: 86_400_000 });
    a.close();
    // The lease is nowhere near expiry; the worktree is simply gone.
    rmSync(join(dir, 'wt-a'), { recursive: true, force: true });

    const b = boardFor('b');
    const findings = b.doctor();
    // One finding, not two: the claim and the file lock it took are the same
    // abandonment, and releasing the claim releases its locks.
    expect(findings.map((finding) => finding.kind)).toEqual(['dead-worktree']);
    expect(b.getIssue(id).status).toBe('open');
    expect(b.locksHeldBy('a')).toHaveLength(0);
    b.close();
  });

  it('keeps a still-live claim and lock if the worktree path reappears before release', () => {
    ensureAgentWorktree('a');
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'worktree path reappeared during sweep' });
    a.claimIssue(id, { leaseMs: 86_400_000 });
    a.holdFiles(['src/reappeared-worktree.ts'], { issueId: id, leaseMs: 86_400_000 });
    a.close();
    rmSync(join(dir, 'wt-a'), { recursive: true, force: true });

    const b = boardFor('b');
    const releaseClaim = b.releaseClaim.bind(b);
    vi.spyOn(b, 'releaseClaim').mockImplementation((issue, options) => {
      ensureAgentWorktree('a');
      return releaseClaim(issue, options);
    });

    expect(b.doctor()).toEqual([]);
    expect(b.getIssue(id).status).toBe('claimed');
    expect(b.db.prepare('SELECT released_at FROM claims WHERE issue_id = ?').get(id).released_at).toBeNull();
    expect(
      b.db.prepare('SELECT released_at FROM file_locks WHERE path = ?').get('src/reappeared-worktree.ts').released_at
    ).toBeNull();
    expect(b.events({ kind: 'doctor.run' })).toHaveLength(0);
    b.close();
  });

  it('reports without changing anything on a dry run', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'expired' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    advance(60_001);
    const b = boardFor('b');
    const findings = b.doctor({ dryRun: true });
    expect(findings).toHaveLength(1);
    expect(b.getIssue(id).status).toBe('claimed');
    b.doctor();
    expect(b.getIssue(id).status).toBe('open');
    b.close();
  });

  it('does not record a doctor event for a dry run', () => {
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'dry-run only' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    advance(60_001);

    const b = boardFor('b');
    expect(b.doctor({ dryRun: true })).toHaveLength(1);
    expect(b.events({ kind: 'doctor.run' })).toHaveLength(0);
    expect(b.health().sweeps).toBe(0);
    b.close();
  });

  it('leaves a live claim from a live worktree alone', () => {
    const a = boardFor('a');
    ensureAgentWorktree('a');
    const { id } = a.createIssue({ title: 'in progress' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    const b = boardFor('b');
    expect(b.doctor()).toHaveLength(0);
    expect(b.getIssue(id).status).toBe('claimed');
    b.close();
  });
});

describe('the board maintains itself, because nobody remembers to', () => {
  it('keeps my own claim alive because my worktree is still there', () => {
    const a = boardFor('a');
    mkdirSync(join(dir, 'wt-a'), { recursive: true });
    const { id } = a.createIssue({ title: 'a task that outlives its lease' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    // An hour later, and nobody has sent a heartbeat. That is not negligence:
    // `claim.renew` fired ONCE in 308 events, because a lease that depends on
    // the holder remembering is not a liveness signal, it is a countdown that
    // always runs out. What an agent cannot forget is that it exists.
    advance(3_600_000);
    const later = boardFor('a');
    expect(later.autoSweep().renewed).toEqual([id]);
    expect(later.getIssue(id).status).toBe('claimed');
    // And nothing for a sweep to find, which is the point: it was never stale.
    expect(later.doctor({ dryRun: true })).toHaveLength(0);
    later.close();
  });

  it('releases a claim whose worktree is gone, with nobody running doctor', () => {
    // `doctor` had been invoked ZERO times in 308 events while four of five
    // unreleased claims sat expired on the board. Not because nobody needed it:
    // because remembering to run it is the discipline a lease cannot rely on.
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'the agent walked away' });
    a.claimIssue(id, { leaseMs: 86_400_000 });
    a.close();
    rmSync(join(dir, 'wt-a'), { recursive: true, force: true });

    const b = boardFor('b');
    const { released } = b.autoSweep();
    expect(released.length).toBeGreaterThan(0);
    expect(b.getIssue(id).status).toBe('open');
    b.close();
  });

  it('renews nothing for an agent that cannot show it still exists', () => {
    // No `wt-a` on disk. An agent with no worktree has no evidence of life, so
    // it keeps the old manual contract rather than being believed on its word.
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'outside a worktree' });
    a.claimIssue(id, { leaseMs: 60_000 });
    a.close();
    advance(120_000);
    const later = boardFor('a');
    expect(later.autoSweep().renewed).toEqual([]);
    expect(later.getIssue(id).status).toBe('open');
    later.close();
  });

  it('records a sweep only when it actually reclaimed something', () => {
    // The sweep runs on every command. An event per invocation turned a
    // six-event board into one that was two-thirds sweep noise — the same
    // flood the tailing fix was written for — and `health` would inflate the
    // very number it was reporting. A sweep that found nothing is not a fact.
    const a = boardFor('a');
    expect(a.health().sweeps).toBe(0);
    for (let index = 0; index < 10; index += 1) a.autoSweep();
    expect(a.events({ since: 0, limit: 1000 }).filter((e) => e.kind === 'doctor.run')).toHaveLength(0);
    expect(a.health().sweeps).toBe(0);

    // Now something IS stale, and the reclaim is on the record.
    const { id } = a.createIssue({ title: 'abandoned mid-task' });
    a.claimIssue(id, { leaseMs: 1 });
    rmSync(join(dir, 'wt-a'), { recursive: true, force: true });
    a.autoSweep();
    expect(a.events({ since: 0, limit: 1000 }).filter((e) => e.kind === 'doctor.run')).toHaveLength(1);
    expect(a.health().sweeps).toBe(1);
    a.close();
  });

  it('records partial sweep activity when a later stale release fails', () => {
    ensureAgentWorktree('a');
    ensureAgentWorktree('b');
    const a = boardFor('a');
    const b = boardFor('b');
    a.holdFiles(['src/partial-sweep-a.ts'], { leaseMs: 1 });
    b.holdFiles(['src/partial-sweep-b.ts'], { leaseMs: 1 });
    advance(2);

    const releaseFiles = a.releaseFiles.bind(a);
    let releaseCount = 0;
    a.releaseFiles = (...args) => {
      releaseCount += 1;
      if (releaseCount === 2) throw new Error('injected later release failure');
      return releaseFiles(...args);
    };

    expect(() => a.doctor()).toThrow('injected later release failure');
    expect(a.db.prepare('SELECT COUNT(*) n FROM file_locks WHERE released_at IS NOT NULL').get().n).toBe(1);
    const [partialSweep] = a.events({ kind: 'doctor.run' });
    expect(partialSweep.message).toBe('1 stale holding(s) released before sweep failed');
    expect(JSON.parse(partialSweep.data)).toEqual({ partial: true });
    expect(a.health().sweeps).toBe(1);
  });

  it('writes a renew event only when the lease actually needed it', () => {
    // Every command writing a `claim.renew` would turn the log into the thing
    // `watch` already had to be fixed for once: a few hundred events reprinted
    // on every poll, forever, and never anything new.
    const a = boardFor('a');
    mkdirSync(join(dir, 'wt-a'), { recursive: true });
    const { id } = a.createIssue({ title: 'busy' });
    a.claimIssue(id, { leaseMs: 86_400_000 });
    a.close();
    const later = boardFor('a');
    // The lease is a day out, so ten commands in a row renew nothing.
    for (let index = 0; index < 10; index += 1) later.autoSweep();
    expect(later.events({ since: 0, limit: 1000 }).filter((e) => e.kind === 'claim.renew')).toHaveLength(0);
    later.close();
  });

  it('reports the traffic mix and says what the board actually is', () => {
    // The question was previously answered by hand-writing SQL against a
    // schema, which means the next agent answers it differently or not at all.
    const a = boardFor('a');
    a.createIssue({ title: 'one' });
    const report = a.health();
    expect(report.total).toBeGreaterThan(0);
    expect(report.sweeps).toBe(0);
    expect(report.issues.imported).toBe(0);
    a.close();
  });

  it('counts one file lock as one lock, whatever the log says', () => {
    // The log is not a source of truth about locks: holding is one event per
    // command and releasing is one per file, so an agent that takes three files
    // writes one row and, later, three. The table has one row per lock.
    const a = boardFor('a');
    a.holdFiles(['src/one.ts', 'src/two.ts', 'src/three.ts']);
    const report = a.health();
    expect(report.locks.taken).toBe(3);
    expect(report.locks.live).toBe(3);
    expect(report.locks.released).toBe(0);
    a.close();
  });

  it('splits the activity mix by unit, because the two are not additive', () => {
    /**
     * The defect this pins. `health` summed per-command and per-file events into
     * one total, reported a share computed over the sum, and that number reached
     * AGENTS.md as a finding: "66% of all traffic is file locks, 66% of that is
     * lock.release". Both halves described the ENCODING. Holding three files is
     * ONE event; releasing them is THREE.
     *
     * The split is derived from the data — a row that names a path is about one
     * file, a row that does not is about one command — so it cannot drift away
     * from the event schema the way a hand-maintained list would.
     */
    const a = boardFor('a');
    a.holdFiles(['src/one.ts', 'src/two.ts', 'src/three.ts']);
    a.holdFiles(['src/four.ts']);
    const { activity, byKind } = a.health();
    // Both hold commands are per-command: one event each, whatever the count.
    expect(activity.perCommand['lock.hold']).toBe(2);
    expect(activity.perCommand['lock.release']).toBeUndefined();
    // Nothing here named a path on a hold, so no hold is in the per-file bucket.
    expect(activity.perFile['lock.hold']).toBeUndefined();
    // The two buckets partition the kinds without pretending to be one number.
    const kindsIn = (bucket) => Object.keys(bucket).reduce((sum, kind) => sum + byKind[kind], 0);
    expect(kindsIn(activity.perCommand) + kindsIn(activity.perFile)).toBe(a.health().total);
    expect(activity.perCommandTotal).toBe(kindsIn(activity.perCommand));
    a.close();
  });

  it('never reports a share over the two units added together', () => {
    // The shape is the guarantee: there is no `lockShare` to reach for, so the
    // wrong number cannot be recomputed by the next agent from a stale comment.
    const a = boardFor('a');
    a.holdFiles(['src/one.ts']);
    const report = a.health();
    expect(report).not.toHaveProperty('lockShare');
    expect(report).not.toHaveProperty('lockEvents');
    a.close();
  });

  it('counts the handoff import and the live work separately', () => {
    const a = boardFor('a');
    a.createIssue({ title: 'imported', origin: 'HANDOFF.md#1' });
    a.createIssue({ title: 'imported too', origin: 'e2e/OPEN_PROBLEMS.md#p2-thing' });
    a.createIssue({ title: 'a peer finding' });
    a.createIssue({ title: 'from a branch', origin: 'main: 2026-09-28' });
    const { issues } = a.health();
    expect(issues).toMatchObject({ open: 4, live: 2, imported: 2 });
    a.close();
  });

  it('reports an idle live finding rather than deleting it', () => {
    // A finding nobody has come back for is one that has not been moved to the
    // handoff docs, which is where a finding is supposed to end up. Deleting it
    // would destroy a real observation because nobody happened to be looking.
    const a = boardFor('a');
    const { id } = a.createIssue({ title: 'found once, never revisited' });
    expect(a.health().idleLive).toEqual([]);
    advance(IDLE_LIVE_MS + 1_000);
    const idle = a.health().idleLive;
    expect(idle.map((issue) => issue.id)).toEqual([id]);
    // Still there. Reported is not the same as removed.
    expect(a.getIssue(id).status).toBe('open');
    a.close();
  });
});

describe('the event log is the swarm talking', () => {
  it('orders every mutation under one increasing sequence', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'lifecycle' });
    board.claimIssue(id, { leaseMs: 60_000 });
    board.comment(id, 'the tricky part is the after state');
    board.holdFiles(['src/lifecycle.ts'], { issueId: id });
    board.resolveIssue(id, { note: 'fixed in the adapter' });
    board.closeIssue(id, { agent: 'reviewer' });
    const events = board.events({ issue: id });
    expect(events.map((event) => event.kind)).toEqual([
      'issue.create',
      'claim.acquire',
      'issue.comment',
      'lock.hold',
      'issue.resolve',
      // A close releases the claim's files, so the lock's release is in the
      // thread between the resolution and the close, and a reader can see that
      // the files went back at the moment the work was declared finished.
      'lock.release',
      'issue.close',
    ]);
    expect(events.map((event) => event.seq)).toEqual([...events.map((event) => event.seq)].sort((a, b) => a - b));
  });

  it('pages from a sequence number, so a watcher does not re-read the log', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'paged' });
    board.comment(id, 'one');
    const checkpoint = board.lastSeq();
    board.comment(id, 'two');
    expect(board.events({ since: checkpoint }).map((event) => event.message)).toEqual(['two']);
    expect(board.events({ issue: id, since: 0 })).toHaveLength(3);
  });

  it('carries an issue-less note, which is how one agent addresses the swarm', () => {
    const board = boardFor('a');
    board.note('I am touching StoreContext for the next hour');
    const [event] = board.events({ since: 0, kind: 'note' });
    expect(event.issue_id).toBeNull();
    expect(event.message).toBe('I am touching StoreContext for the next hour');
  });

  /**
   * A note is a POINTER, and a pointer has to fit.
   *
   * Nothing capped a message at any layer, so a 5000-character note was stored
   * whole and `watch` printed it as ONE 5100-character line — the log becomes a
   * wall that every later reader scrolls past. The obvious repair is to truncate,
   * and that is exactly what this repository has already written down as a defect
   * in `truncate()`: `slice(0, 70)` with no ellipsis produced a title that read as
   * a finished sentence, and an agent working from half a message cannot tell
   * that is what it has. So the cap REJECTS, names the limit, and says where the
   * finding belongs.
   */
  it('refuses an over-long message instead of truncating it', () => {
    const board = boardFor('a');
    expect(MAX_MESSAGE_CHARS).toBe(4096);
    // Exactly at the limit is allowed: a cap that rejects the boundary value
    // would be off by one against every author who counted.
    const atLimit = board.note('x'.repeat(MAX_MESSAGE_CHARS));
    expect(board.events({ since: 0, kind: 'note' }).map((event) => event.message)).toEqual([
      'x'.repeat(MAX_MESSAGE_CHARS),
    ]);
    expect(atLimit.seq).toBeGreaterThan(0);
    // One character over is refused, and NOTHING is written.
    expect(() => board.note('x'.repeat(MAX_MESSAGE_CHARS + 1))).toThrow(BoardError);
    expect(() => board.note('x'.repeat(MAX_MESSAGE_CHARS + 1))).toThrow(/4096-character board limit/);
    expect(board.events({ since: 0, kind: 'note' })).toHaveLength(1);
    // The error must not read as a truncated message would: it says nothing was
    // written, and where the finding goes instead.
    try {
      board.note('x'.repeat(MAX_MESSAGE_CHARS + 1));
      expect.unreachable('the over-long note should have been refused');
    } catch (error) {
      expect(error.message).toMatch(/nothing was written/);
      expect(error.message).toMatch(/handoff document/);
      expect(error.message).toMatch(/Nothing is truncated/);
    }
  });

  it('caps every text-carrying EVENT, because they all pass through one place', () => {
    const board = boardFor('a');
    const { id } = board.createIssue({ title: 'capped' });
    const over = 'x'.repeat(MAX_MESSAGE_CHARS + 1);
    // claim, comment, defer, reopen, resolve and close all carry prose, and all of
    // them reach addEvent. The test names them so a future command cannot quietly
    // add a path around the one guard.
    expect(() => board.claimIssue(id, { note: over })).toThrow(/board limit/);
    expect(() => board.comment(id, over)).toThrow(/board limit/);
    expect(() => board.deferIssue(id, { reason: over })).toThrow(/board limit/);
    // resolve and close need the live claim first, which the refused claim above
    // did not take — so take it with a short note.
    board.claimIssue(id, { note: 'taking it' });
    expect(() => board.resolveIssue(id, { note: over })).toThrow(/board limit/);
    // `close` refuses an unresolved issue before it reaches the guard, and refuses
    // the resolver as verifier, so resolve for real and let ANOTHER agent try to
    // close it — which is the only way `closeIssue` is reachable at all.
    board.resolveIssue(id, { note: 'resolved for real' });
    expect(() => board.closeIssue(id, { agent: 'b', note: over })).toThrow(/board limit/);
    // Nothing was written by any of them: the issue is still open-and-resolved
    // rather than closed, and the only note on the board is the short one.
    expect(board.getIssue(id).status).toBe('resolved');
    // The refused `claim --note` left no claim.acquire behind, and the short note
    // that was allowed is the only prose on the board.
    expect(board.events({ kind: 'claim.acquire' }).map((event) => event.message)).toEqual(['claimed: taking it']);
    expect(board.events({ kind: 'note' })).toHaveLength(0);
    // An issue BODY is not an event, and is not capped: a body is a document an
    // issue points at, not a log line, so it has no reader to protect.
    expect(() => board.createIssue({ title: 'with a long body', body: over })).not.toThrow();
  });
});

describe('the schema this script writes', () => {
  /**
   * A v1 board, built by hand from the old shape.
   *
   * Three things here were wrong before they were pinned. The version row was
   * only ever INSERTed, so a migrated board stayed at v1 and re-migrated on
   * every open; then the fix that corrected that stamped the version even when
   * no migration had run; and then that one discarded the migration's return
   * value, which put the first bug back. A lock whose `issue_id` named a missing
   * issue — which v1 accepted, because that column had no foreign key — aborted
   * the whole migration under v2's foreign keys, leaving a board no command
   * could open, and therefore no way to repair it.
   */
  const buildV1Board = (target) => {
    const db = new DatabaseSync(join(target, 'board.db'));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE issues (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'prod', status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'normal', origin TEXT, created_by TEXT NOT NULL,
        resolver TEXT, resolved_at TEXT, verified_by TEXT, verified_at TEXT,
        defer_reason TEXT, defer_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE file_locks (
        path TEXT NOT NULL, agent_id TEXT NOT NULL, issue_id TEXT, worktree TEXT,
        acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, released_at TEXT,
        PRIMARY KEY (path, agent_id));
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, agent_id TEXT NOT NULL,
        kind TEXT NOT NULL, issue_id TEXT, path TEXT, message TEXT, data TEXT);
    `);
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '1')").run();
    db.prepare('INSERT INTO issues (id, title, created_by, created_at, updated_at) VALUES (?,?,?,?,?)').run(
      'ph-1',
      'a v1 defect',
      'old',
      now,
      now
    );
    db.prepare('INSERT INTO file_locks (path, agent_id, issue_id, acquired_at, expires_at) VALUES (?,?,?,?,?)').run(
      'src/good.ts',
      'old',
      'ph-1',
      now,
      future
    );
    // What v1 accepted and v2 must survive: a lock naming an issue that is gone.
    db.prepare('INSERT INTO file_locks (path, agent_id, issue_id, acquired_at, expires_at) VALUES (?,?,?,?,?)').run(
      'src/orphan.ts',
      'old',
      'ph-404',
      now,
      future
    );
    db.close();
  };

  it('migrates a v1 board once, advances the version, and survives a dangling id', () => {
    buildV1Board(dir);
    const first = boardFor('a');
    // The full chain runs and the board lands on v4.
    expect(first.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value).toBe('4');
    // The attribution v1 DID know about is carried forward, and the dangling one
    // is named in the log rather than silently dropped or fatally re-attempted.
    expect(first.locksFor('ph-1').map((lock) => lock.path)).toEqual(['src/good.ts']);
    const migration = first.events({ kind: 'board.migrate' });
    expect(migration).toHaveLength(2);
    expect(JSON.parse(migration[0].data)).toMatchObject({ moved: 1, dropped_dangling_issue: 1 });
    first.close();

    // A second open must not re-migrate, or every command anyone ever runs
    // repeats the work.
    const second = boardFor('a');
    expect(second.events({ kind: 'board.migrate' })).toHaveLength(2);
    expect(second.locksFor('ph-1').map((lock) => lock.path)).toEqual(['src/good.ts']);
    second.close();
  });

  /**
   * The v2 → v3 index reads the EVENT LOG, and the event log outlives the issues
   * table: closing an issue appends `issue.close` rather than deleting the row,
   * and an imported board names issues it never created. So a dangling `issue_id`
   * is the ordinary case, not corruption.
   *
   * It is also the case that made this migration unusable. `issue_files.issue_id`
   * is a real foreign key and SQLite does not apply `ON CONFLICT` to one, so the
   * natural `INSERT OR IGNORE` raised `FOREIGN KEY constraint failed` partway
   * through and left the board at v2 — measured on the operator's own board: 143
   * references indexed, then the raise. A migration that half-runs and refuses is
   * better than silent corruption, but the board still cannot be opened, which is
   * the outcome this step exists to remove.
   */
  const buildV2BoardWithADanglingEvent = (target) => {
    const seeded = boardFor('a');
    const live = seeded.createIssue({ title: 'live', files: ['src/live.ts'], holdFiles: false });
    // An event naming an issue that does not exist, which is what a closed or
    // imported issue leaves behind.
    seeded.db
      .prepare(
        `INSERT INTO events (ts, agent_id, kind, issue_id, data)
         VALUES (?, 'a', 'file.reference', 'ph-404', ?)`
      )
      .run(new Date().toISOString(), JSON.stringify({ files: ['src/orphan.ts'], held: false }));
    seeded.db.exec('DELETE FROM issue_files');
    seeded.db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    seeded.close();
    return live.id;
  };

  it('indexes the v2 event log and survives a dangling issue reference', () => {
    const liveId = buildV2BoardWithADanglingEvent(dir);
    // The whole point: opening must not raise.
    const board = boardFor('a');
    expect(board.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value).toBe('4');
    // The issue that exists is indexed, and the one that does not is named in the
    // log rather than silently dropped or fatally re-attempted — the same
    // treatment `migrateFileLockAttribution` gives its own dangling ids.
    const rows = board.db.prepare('SELECT path FROM issue_files ORDER BY path').all();
    expect(rows.map((row) => row.path)).toEqual(['src/live.ts']);
    expect(board.issuesForPath('src/live.ts').map((issue) => issue.id)).toEqual([liveId]);
    const migration = board.events({ kind: 'board.migrate' });
    expect(JSON.parse(migration.at(-1).data)).toMatchObject({ from: 2, to: 3, dropped_dangling_issue: 1 });
    board.close();

    // And a second open neither re-migrates nor re-raises.
    const second = boardFor('a');
    // A literal, not `migration.length`: an expectation derived from the run under
    // test cannot fail when that run double-emits, which is the failure this is here
    // to catch. One v2 board runs step 2 alone, so exactly one migrate event.
    expect(migration).toHaveLength(1);
    expect(second.events({ kind: 'board.migrate' })).toHaveLength(1);
    expect(second.db.prepare('SELECT COUNT(*) AS n FROM issue_files').get().n).toBe(1);
    second.close();
  });

  it('refuses a board written by a newer script, without having touched it', () => {
    buildV1Board(dir);
    const raw = new DatabaseSync(join(dir, 'board.db'));
    raw.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    // A board from a newer script need not have a table THIS script declares —
    // which is exactly why the guard has to run before `exec(SCHEMA)`, whose
    // CREATE TABLE IF NOT EXISTS would otherwise re-create it, leaving a board
    // half-adopting the very schema it is refusing.
    raw.exec('DROP TABLE file_locks');
    raw.close();

    expect(() => boardFor('a')).toThrow(/schema is v99/);
    const after = new DatabaseSync(join(dir, 'board.db'));
    const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    expect(tables.map((row) => row.name)).not.toContain('file_locks');
    after.close();
  });

  it('does not stamp a version it did not earn', () => {
    buildV1Board(dir);
    const raw = new DatabaseSync(join(dir, 'board.db'));
    // An unreadable version row reads as "no version" — and "no version" must
    // not be taken as licence to claim the board is current. An earlier fix
    // stamped v2 whenever no migration had run, which announces a migrated
    // board while every lock's attribution still sits in a column nothing reads.
    raw.prepare("UPDATE meta SET value = 'unknown' WHERE key = 'schema_version'").run();
    raw.close();

    const board = boardFor('a');
    const version = board.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value;
    expect(String(version)).not.toBe('2');
    // And nothing was silently moved on its way past.
    expect(board.db.prepare('SELECT COUNT(*) AS n FROM issue_locks').get().n).toBe(0);
  });

  /**
   * The schema COLLISION, and it is the reason the number alone is not a guard.
   *
   * Two branches each raised `SCHEMA_VERSION` to 3 and each called their own
   * first step "v2" — the same version main had already spent on something
   * else. A board stamped 2 by main therefore meant two different schemas, and
   * nothing in the format could tell them apart.
   *
   * What turned that into silent data loss is the SECOND half, and it is the
   * half a version guard does not cover: `runMigrations` answered `false` for a
   * version it had no step for. `false` is the caller's signal for "a migration
   * ran and had nothing to do", and it is the value that withholds the version
   * stamp — so the board sat at 2 with the new table created empty by
   * `exec(SCHEMA)` and no error anywhere. `integration/merge-sweep` shipped
   * exactly this and is still unmerged.
   *
   * Raised on this script's OWN `migrationSteps` rather than by building a
   * branch's schema, because that is the shape that has to be caught: a script
   * that adds a table, bumps the number, and forgets the step. Going through
   * `open()` rather than calling `runMigrations` directly is the point — the
   * defect only ever reached a caller that OPENED a board, and the first
   * version of this case called the method instead, so it exercised the guard
   * without exercising anything that could produce it.
   */
  it('refuses to open a version it claims to migrate but has no step for', () => {
    // A real v1 board, so `existing` is inside (0, SCHEMA_VERSION) and the
    // migration path is reached. This script writes v2 and its steps hold only
    // `1`; emptying them is precisely the state a v3 branch ships when it forgot
    // to add `steps[2]`. Before the guard, this opened successfully and reported
    // nothing.
    buildV1Board(dir);
    const board = new Board({ dir, identity: identityFor('a') });
    board.migrationSteps = () => ({});
    expect(() => board.open()).toThrow(/no v1 migration step/);
    // And the version was NOT stamped, which is what `false` used to cause.
    const after = new DatabaseSync(join(dir, 'board.db'));
    expect(after.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value).toBe('1');
    after.close();
  });

  it('refuses a gap in the middle of the chain, which the pre-flight cannot see', () => {
    /**
     * The three refusal tests around this one all stub `migrationSteps` to `{}`,
     * which means `requireMigrationStep(1)` throws FIRST and the loop body never
     * executes. Deleting the entire `if (!step) throw` block from `runMigrations`
     * left this suite green — the loop's own refusal had no test that could reach
     * it, and it is the only thing standing between a v1 board and a stamp
     * written over a missing step.
     *
     * So the stub here keeps step 1 and drops step 2: the pre-flight is satisfied,
     * and only the loop can catch this.
     */
    buildV1Board(dir);
    const board = new Board({ dir, identity: identityFor('a') });
    board.migrationSteps = () => ({ 1: () => true });
    expect(() => board.open()).toThrow(/no step for v2/);
    const after = new DatabaseSync(join(dir, 'board.db'));
    // The version row is the thing at stake, and it must not have moved even
    // though step 1 ran and reported success.
    expect(after.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value).toBe('1');
    after.close();
  });

  it('withholds the version stamp when ANY step in the chain declines', () => {
    /**
     * `runMigrations` used to return one step's value, so `false` from that step
     * withheld the stamp. The loop made it an ANY with `||`, which inverted the
     * guarantee the method's own comment states: step 1 declining and step 2
     * succeeding stamped the board over step 1's unmigrated data. Reproduced
     * before the fix — a v1 board stamped v3 with an empty `issue_files`.
     */
    buildV1Board(dir);
    const board = new Board({ dir, identity: identityFor('a') });
    // Step 1 declines, step 2 succeeds: the shape an OR gets wrong and an AND
    // does not. Nothing is thrown, so the refusal has to be the silent one.
    board.migrationSteps = () => ({ 1: () => false, 2: () => true, 3: () => true });
    expect(() => board.open()).not.toThrow();
    const after = new DatabaseSync(join(dir, 'board.db'));
    try {
      expect(after.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value).toBe('1');
    } finally {
      after.close();
      board.close();
    }
  });

  it('still migrates the version it does have a step for', () => {
    // The guard must not become a blanket refusal: v1 is a version this script
    // genuinely knows how to move, and refusing it would strand every v1 board.
    buildV1Board(dir);
    const board = boardFor('a');
    expect(board.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value).toBe('4');
    board.close();
  });

  it('leaves no half-open board when a migration refuses', () => {
    // `open()` assigns `this.db` before `migrate()` runs, and its first line is
    // `if (this.db) return this`. So a refusal that left the handle in place
    // meant the natural recovery — catch, fix, retry — got a board back on the
    // second call with `migrate()` never re-run and NO error, which is the
    // unmigrated board the guard exists to prevent.
    // A v1 board, so `existing` is inside (0, SCHEMA_VERSION) and the guard is
    // reached at all — a fresh board is 0 and is stamped without migrating.
    buildV1Board(dir);
    const board = new Board({ dir, identity: identityFor('a') });
    // Stand in for a script whose steps do not cover v1.
    board.migrationSteps = () => ({});
    expect(() => board.open()).toThrow(/no v1 migration step/);
    expect(board.db).toBeNull();
    // And the retry actually retries, rather than short-circuiting.
    delete board.migrationSteps;
    const reopened = board.open();
    expect(reopened.db).not.toBeNull();
    expect(reopened.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value).toBe('4');
    reopened.close();
  });

  it('leaves no half-open board when the statements BEFORE migrate() fail', () => {
    // The gap a `try` that wrapped only `migrate()` left open. `new
    // DatabaseSync` SUCCEEDS on a corrupt file — the handle is allocated and
    // only fails when a statement runs — so the first `PRAGMA` throws and
    // `migrate()` is never reached. Verified against the previous commit and
    // against main: same half-open board, same silent second `open()`.
    writeFileSync(join(dir, 'board.db'), 'this is not a sqlite database');
    const board = new Board({ dir, identity: identityFor('a') });
    expect(() => board.open()).toThrow();
    expect(board.db, 'a failed open left a live handle, so a retry short-circuits').toBeNull();
  });

  it('retries a busy journal-mode probe during first-open contention', () => {
    const board = new Board({ dir, identity: identityFor('wal-retry') });
    const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
    board.db = { exec: vi.fn() };
    const currentJournalMode = vi
      .spyOn(board, 'currentJournalMode')
      .mockImplementationOnce(() => {
        throw busy;
      })
      .mockReturnValueOnce('wal');

    expect(board.enableWriteAheadLog({ attempts: 2, delayMs: 0 })).toBe('wal');
    expect(currentJournalMode).toHaveBeenCalledTimes(2);
    expect(board.db.exec).not.toHaveBeenCalled();
  });

  it('does not fail open when the final journal-mode probe stays busy', () => {
    const board = new Board({ dir, identity: identityFor('wal-busy') });
    const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
    board.db = { exec: vi.fn() };
    const currentJournalMode = vi.spyOn(board, 'currentJournalMode').mockImplementation(() => {
      throw busy;
    });

    expect(board.enableWriteAheadLog({ attempts: 2, delayMs: 0 })).toBeNull();
    expect(currentJournalMode).toHaveBeenCalledTimes(3);
    expect(board.db.exec).not.toHaveBeenCalled();
  });

  it('retries an extended busy error from WAL conversion', () => {
    const board = new Board({ dir, identity: identityFor('wal-conversion-busy') });
    const busy = Object.assign(new Error('database is locked'), { errcode: 517 });
    const exec = vi
      .fn()
      .mockImplementationOnce(() => {
        throw busy;
      })
      .mockImplementationOnce(() => {});
    board.db = { exec };
    const currentJournalMode = vi
      .spyOn(board, 'currentJournalMode')
      .mockReturnValueOnce('delete')
      .mockReturnValueOnce('delete')
      .mockReturnValueOnce('wal');

    expect(board.enableWriteAheadLog({ attempts: 2, delayMs: 0 })).toBe('wal');
    expect(currentJournalMode).toHaveBeenCalledTimes(3);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('does not hide non-busy errors from the WAL conversion', () => {
    const board = new Board({ dir, identity: identityFor('wal-error') });
    const ioError = Object.assign(new Error('disk I/O error'), { errcode: 10 });
    board.db = {
      exec: vi.fn(() => {
        throw ioError;
      }),
    };
    vi.spyOn(board, 'currentJournalMode').mockReturnValue('delete');

    expect(() => board.enableWriteAheadLog({ attempts: 2, delayMs: 0 })).toThrow(ioError);
    expect(board.db.exec).toHaveBeenCalledTimes(1);
  });

  it('refuses before it creates anything, not after', () => {
    // The two refusals in `migrate()` have to agree: a newer board is refused
    // BEFORE `exec(SCHEMA)` precisely so it does not half-adopt a schema, and a
    // missing migration step must not re-create that hazard one line later.
    buildV1Board(dir);
    const board = new Board({ dir, identity: identityFor('a') });
    board.migrationSteps = () => ({});
    expect(() => board.open()).toThrow(/no v1 migration step/);
    const after = new DatabaseSync(join(dir, 'board.db'));
    const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    // Only the v1 board's own tables: nothing from this script's SCHEMA.
    expect(tables.map((row) => row.name)).not.toContain('issue_locks');
    expect(tables.map((row) => row.name)).not.toContain('claims');
    after.close();
  });
});

describe('one board is shared by every worktree', () => {
  it("lets a second process see the first one's claims and locks", () => {
    const a = liveBoardFor('a');
    const { id } = a.createIssue({ title: 'shared' });
    a.claimIssue(id, { leaseMs: 600_000 });
    a.holdFiles(['src/shared.ts'], { issueId: id });
    a.close();

    // A separate connection, which is what a second worktree's process is.
    const b = new Board({ dir, identity: identityFor('b') }).open();
    expect(b.getIssue(id).status).toBe('claimed');
    expect(b.liveClaimOrNull(id).agent_id).toBe('a');
    expect(b.checkPath('src/shared.ts').holders[0].agent_id).toBe('a');
    b.close();
  });
});

describe('separate processes, not just separate connections', () => {
  /** Runs the CLI in its own process and resolves with its exit code. */
  const spawnCli = (args, agent) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args, '--dir', dir, '--agent', agent], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      child.on('close', (code) => resolve({ code, out, err }));
    });

  it('lets exactly one of ten processes claim one issue', async () => {
    const board = liveBoardFor('setup');
    const { id } = board.createIssue({ title: 'contended by ten processes' });
    board.close();

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) => spawnCli(['claim', id], `racer-${index}`))
    );
    const winners = results.filter((result) => result.code === 0);
    const refused = results.filter((result) => result.code === 3);
    expect(winners).toHaveLength(1);
    expect(refused).toHaveLength(9);
    // A refusal must name the winner, or a loser cannot tell a race from a bug.
    expect(refused[0].err).toMatch(/claimed by racer-/);

    const after = new Board({ dir, identity: identityFor('audit') }).open();
    expect(after.getIssue(id).status).toBe('claimed');
    const holder = after.liveClaimOrNull(id).agent_id;
    expect(winners[0].out).toContain(`claimed by ${holder}`);
    expect(after.events({ issue: id }).filter((event) => event.kind === 'claim.acquire')).toHaveLength(1);
    after.close();
  }, 180_000);

  it('survives many processes opening a board that does not exist yet', async () => {
    /**
     * The first-open race. `PRAGMA journal_mode` needs a lock on the file that
     * SQLite's busy handler does NOT wait for, and the version row used to be
     * read-then-inserted outside a transaction. It reproduced on roughly one
     * process in twelve, intermittently, with every in-process test green —
     * which is to say it would have been found the first morning a swarm woke
     * up, and never before.
     *
     * Twenty-four processes, because ten was not enough: the first fix
     * (reordering the pragmas) turned 74 failures per 640 into 2, and a
     * ten-process test could not see the difference. This one asserts on the
     * error text, so the failure mode names itself.
     */
    rmSync(dir, { recursive: true, force: true });
    const results = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        spawnCli(['new', `first command from ${index}`, '--json'], `opener-${index}`)
      )
    );
    const failed = results.filter((result) => result.code !== 0);
    expect(failed.map((result) => result.err.split('\n')[0])).toEqual([]);
    const after = new Board({ dir, identity: identityFor('audit') }).open();
    expect(after.listIssues()).toHaveLength(24);
    after.close();
  }, 180_000);

  it('converts a fresh board to WAL once, and skips the conversion afterwards', async () => {
    // The name used to claim "whoever gets there first", which is a claim about
    // a RACE, and the test was single-process and sequential: delete the retry
    // loop in enableWriteAheadLog and it still passed. The race is covered by the
    // twenty-four-process test above; this one covers the skip.
    rmSync(dir, { recursive: true, force: true });
    const board = new Board({ dir, identity: identityFor('wal') }).open();
    expect(board.currentJournalMode()).toBe('wal');
    board.close();
    // A second open must not re-attempt the conversion: the exclusive lock is
    // only ever contended by the open that creates the file.
    const again = new Board({ dir, identity: identityFor('wal') }).open();
    expect(again.currentJournalMode()).toBe('wal');
    again.close();
  }, 180_000);
});

describe('durations', () => {
  it('reads every unit an agent is likely to type', () => {
    expect(parseDuration('45m')).toBe(2_700_000);
    expect(parseDuration('2h')).toBe(7_200_000);
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('30')).toBe(1_800_000);
    expect(parseDuration(undefined, 1234)).toBe(1234);
    expect(() => parseDuration('soon')).toThrow(/not a duration/);
  });
});

describe('identity defaults to the branch, which is the unit of work', () => {
  it('uses the current git branch and records the worktree', () => {
    const identity = resolveIdentity({ cwd: process.cwd(), env: {} });
    expect(identity.agentId).toMatch(/[\w./@-]+/);
    expect(identity.worktree ?? '').toContain('/');
  });

  it('prefers an explicit agent, then the environment', () => {
    expect(resolveIdentity({ agent: 'reviewer', cwd: dir, env: {} }).agentId).toBe('reviewer');
    expect(resolveIdentity({ cwd: dir, env: { AGENT_BOARD_AGENT: 'from-env' } }).agentId).toBe('from-env');
  });

  const named = (agent) => resolveIdentity({ agent, cwd: dir, env: {} }).agentId;

  it('keeps a safe name exactly and never merges two different names (PEWORK-1295)', () => {
    for (const safe of ['task/review_a', 'detached@1a2b3c4', 'a.b+c-d', 'from-env']) expect(named(safe)).toBe(safe);
    const raw = [
      'task/review%a',
      'task/review_a',
      'task/review a',
      'task/review#a',
      'task/r\u00e9view',
      'task/r\u00e8view',
    ];
    const ids = raw.map(named);
    expect(new Set(ids).size).toBe(raw.length);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9._/@+~-]+$/);
    for (const id of [ids[0], ids[2]]) expect(id).toMatch(/^task\/review_a~[0-9a-f]{12}$/);
    // An identity as the board shows it, passed back in, is that same agent: holder recovery relies on it.
    for (const id of ids) {
      expect(named(id)).toBe(id);
      expect(resolveIdentity({ cwd: dir, env: { AGENT_BOARD_AGENT: id } }).agentId).toBe(id);
    }
    // Only the exact shown form passes through; a lookalike is still sanitised.
    expect(named('a%b~123456789012')).toMatch(/^a_b_123456789012~[0-9a-f]{12}$/);
    expect(named('a~12')).toMatch(/^a_12~[0-9a-f]{12}$/);
    // The same name is the same agent on every invocation, from any source.
    expect(named('task/review%a')).toBe(ids[0]);
    expect(resolveIdentity({ cwd: dir, env: { AGENT_BOARD_AGENT: 'task/review%a' } }).agentId).toBe(ids[0]);
  });

  it('does not let two real branches that once aliased share a claim or a lock (PEWORK-1295)', () => {
    const repo = join(dir, 'alias-repo');
    mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'task/review_a');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x');
    const first = resolveIdentity({ cwd: repo, env: {} });
    git('checkout', '-q', '-b', 'task/review%a');
    const second = resolveIdentity({ cwd: repo, env: {} });
    expect(first.agentId).toBe('task/review_a');
    expect(second.agentId).not.toBe(first.agentId);
    expect(second.agentId).toBe('task/review_a~1b509aa0a1e3');
    expect(resolveIdentity({ agent: 'chosen', cwd: repo, env: { AGENT_BOARD_AGENT: 'from-env' } }).agentId).toBe(
      'chosen'
    );
    expect(resolveIdentity({ cwd: repo, env: { AGENT_BOARD_AGENT: 'from-env' } }).agentId).toBe('from-env');

    const owner = boardFor(first.agentId);
    const { id } = owner.createIssue({ title: 'owned' });
    owner.claimIssue(id);
    owner.holdFiles(['src/x.ts']);
    const other = boardFor(second.agentId);
    expect(() => other.claimIssue(id)).toThrow(/claimed by task\/review_a/);
    expect(() => other.releaseClaim(id)).toThrow();
    owner.claimIssue(id);
    owner.releaseClaim(id);
  });

  /** A repository whose HEAD names a branch given as raw bytes, which no command line can spell. */
  const resolveOnBranchBytes = (repo, branch) => {
    const sha = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repo, encoding: 'utf8' }).trim();
    const ref = Buffer.concat([Buffer.from('refs/heads/'), Buffer.from(branch)]);
    // packed-refs rather than a ref file: some filesystems refuse a file name that is not UTF-8.
    writeFileSync(join(repo, '.git', 'packed-refs'), Buffer.concat([Buffer.from(`${sha} `), ref, Buffer.from('\n')]));
    writeFileSync(join(repo, '.git', 'HEAD'), Buffer.concat([Buffer.from('ref: '), ref, Buffer.from('\n')]));
    return resolveIdentity({ cwd: repo, env: {} });
  };

  // Windows Git converts ref names through UTF-16, so the bytes cannot be set up there.
  it.skipIf(process.platform === 'win32')(
    'keeps real branches apart when they differ only in bytes that decoding would merge (PEWORK-1295)',
    () => {
      const repo = join(dir, 'bytes-repo');
      mkdirSync(repo);
      const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
      git('init', '-q', '-b', 'main');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x');

      // Two invalid bytes, and the U+FFFD that both of them decode to.
      const replacement = resolveOnBranchBytes(repo, [0x61, 0xef, 0xbf, 0xbd]);
      const ids = [
        resolveOnBranchBytes(repo, [0x61, 0xff]).agentId,
        resolveOnBranchBytes(repo, [0x61, 0xfe]).agentId,
        replacement.agentId,
      ];
      expect(new Set(ids).size).toBe(3);
      for (const id of ids) expect(id).toMatch(/^a_~[0-9a-f]{12}$/);
      // A valid branch keeps the identity of its name, and the same bytes stay the same agent.
      expect(replacement.agentId).toBe(named('a\ufffd'));
      expect(replacement.branch).toBe('a\ufffd');
      expect(resolveOnBranchBytes(repo, [0x61, 0xff]).agentId).toBe(ids[0]);
      // A trailing non-breaking space is part of the branch name, not padding around the output.
      const padded = resolveOnBranchBytes(repo, [0x61, 0xc2, 0xa0]);
      expect(padded.branch).toBe('a\u00a0');
      expect(padded.agentId).not.toBe(resolveOnBranchBytes(repo, [0x61]).agentId);
    }
  );

  it('falls back to the session id when there is no repository at all', () => {
    const identity = resolveIdentity({ cwd: dir, env: { KILO_RUN_ID: '720a1945-a960-4ddc-ab57-5a5bc1b92960' } });
    expect(identity.agentId).toBe('session-720a1945');
    expect(identity.sessionId).toBe('720a1945-a960-4ddc-ab57-5a5bc1b92960');
  });
});

describe('the command line', () => {
  /** Runs the real CLI surface, capturing its output and its exit code. */
  const cli = async (args, agent = 'a', cwd = dir) => {
    const out = [];
    const err = [];
    const code = await run([...args, '--dir', dir, '--agent', agent], {
      cwd,
      out: { write: (chunk) => out.push(chunk) },
      err: { write: (chunk) => err.push(chunk) },
    });
    return { code, out: out.join(''), err: err.join('') };
  };

  it('documents itself, because that is the first command a fresh agent runs', async () => {
    const { code, out } = await cli(['help']);
    expect(code).toBe(0);
    for (const command of ['ready', 'claim', 'hold', 'status', 'watch', 'doctor', 'import']) {
      expect(out).toContain(command);
    }
    expect(out).toContain('exit codes');
  });

  it('files, claims, comments and shows an issue end to end', async () => {
    const filed = await cli(['new', 'StoreContext drops hasUnsavedChanges', '--scope', 'history', '--json']);
    expect(filed.code).toBe(0);
    const { id } = JSON.parse(filed.out);
    expect(id).toBe('ph-1');

    const claimed = await cli(['claim', id, '--files', 'src/contexts/StoreContext.tsx']);
    expect(claimed.out).toContain('claimed by a');
    expect(claimed.out).toContain('src/contexts/StoreContext.tsx');

    const shown = await cli(['show', id]);
    expect(shown.out).toContain('claimed by a');
    expect(shown.out).toContain('hasUnsavedChanges');
  });

  it('prints an issue body in `show`, so a long finding has a reader', async () => {
    /**
     * The body is the only place on this board that a document of any length can
     * live: `addEvent` refuses a log line over the limit rather than truncating
     * it, which is what makes "post the issue id" the instruction an agent gets
     * for a finding too long for a message. That instruction is only complete if
     * the reader does not need a second command and a JSON path to see it, and
     * `show`'s text mode printed metadata and the thread and nothing else — the
     * body was in `--json` alone.
     */
    const body = ['# 4,392 citations migrated', '', '- HANDOFF.md §82-§115: 442 -> 0', '- TOOLS.md: 547 -> 0'].join(
      '\n'
    );
    const filed = JSON.parse((await cli(['new', 'a finding too long for a message', '--body', body, '--json'])).out);
    await cli(['comment', filed.id, 'a thread line']);
    const shown = await cli(['show', filed.id]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain('4,392 citations migrated');
    expect(shown.out).toContain('HANDOFF.md §82-§115: 442 -> 0');
    // After the metadata, before the thread, so the document is not buried under
    // the log lines a reader came for.
    expect(shown.out.indexOf('filed by')).toBeLessThan(shown.out.indexOf('4,392 citations migrated'));
    expect(shown.out.indexOf('4,392 citations migrated')).toBeLessThan(shown.out.indexOf('a thread line'));
    expect(JSON.parse((await cli(['show', filed.id, '--json'])).out).issue.body).toBe(body);
  });

  it('prints no body section for an issue filed without one', async () => {
    const filed = JSON.parse((await cli(['new', 'no body at all', '--json'])).out);
    expect((await cli(['show', filed.id])).out).not.toContain('body:');
  });

  it('exits 3 when the issue is already claimed, and 4 when the file is held', async () => {
    const filed = JSON.parse((await cli(['new', 'contended', '--json'])).out);
    await cli(['claim', filed.id]);
    const refused = await cli(['claim', filed.id], 'b');
    expect(refused.code).toBe(3);
    expect(refused.err).toMatch(/claimed by a/);

    const locked = await cli(['hold', 'src/util/draw.ts', '--agent', 'a']);
    expect(locked.code).toBe(0);
    const other = await cli(['hold', 'src/util/draw.ts'], 'b');
    expect(other.code).toBe(4);
    expect(other.err).toMatch(/held by another agent/);
  });

  it('preserves foreign live locks when releasing a claim or force-unlocking a path', async () => {
    const filed = JSON.parse((await cli(['new', 'keep a live lock', '--json'])).out);
    const path = 'src/keep-live-lock.ts';
    expect((await cli(['claim', filed.id, '--files', path])).code).toBe(0);

    const released = await cli(['release', filed.id, '--force'], 'b');
    expect(released.code).toBe(4);
    expect(released.out).toMatch(/released; live file locks remain held/);
    expect(JSON.parse((await cli(['show', filed.id, '--json'])).out).issue.status).toBe('open');

    const unlocked = await cli(['unlock', path, '--force'], 'b');
    expect(unlocked.code).toBe(4);
    expect(unlocked.out).toMatch(/not released, held by another agent/);
    expect((await cli(['check', path], 'b')).code).toBe(1);
  });

  it('reports a retained contributor lock when reopening a claimed issue', async () => {
    const filed = JSON.parse((await cli(['new', 'reopen with contributor lock', '--json'])).out);
    const path = 'src/reopen-cli-contributor.ts';
    expect((await cli(['claim', filed.id, '--files', 'src/reopen-cli-owner.ts'])).code).toBe(0);
    expect((await cli(['hold', path, '--issue', filed.id], 'b')).code).toBe(0);

    const reopened = await cli(['reopen', filed.id]);

    expect(reopened.code).toBe(4);
    expect(reopened.out).toContain('reopened; live file locks remain held');
    expect(reopened.out).toContain(`${path} by b`);
    expect(JSON.parse((await cli(['show', filed.id, '--json'])).out).issue.status).toBe('open');
    expect((await cli(['check', path], 'a')).code).toBe(1);
  });

  it('shows, in `ready`, the files an issue is about and whether they are free', async () => {
    const filed = JSON.parse(
      (await cli(['new', 'P0 — the worst thing in the adapter', '--files', 'src/a.ts', 'src/b.ts', '--json'])).out
    );
    // The column reports the files the issue is ABOUT, and the same column
    // reported locks — so an imported issue, which takes none on purpose, showed
    // `-` for all fifty-four of them and told a reader nothing at all.
    //
    // Your own locks are not contention, so the filer sees its own files free.
    expect((await cli(['ready'])).out).toContain('2 free');
    // Somebody else sees exactly who is in them, by path.
    const asOther = (await cli(['ready'], 'other')).out;
    expect(asOther).toContain('2/2 held: src/a.ts by a, src/b.ts by a');
    expect(asOther).toContain('src/a.ts');
    expect(filed.id).toMatch(/^ph-\d+$/);
  });

  it('reads a title typed before or after a global flag, and after a normal one', async () => {
    // The help lists --json, --agent and --dir as GLOBAL, and a global flag
    // before the command emptied the title: `board --json new "title"` — a
    // normal way to type it — failed with "new needs a title". The test helper
    // always appends its flags LAST, so it could never see this; these call the
    // CLI with the flags genuinely first.
    const withFlagsFirst = async (argv) => {
      const out = [];
      const err = [];
      const code = await run([...argv, '--dir', dir], {
        cwd: dir,
        out: { write: (chunk) => out.push(chunk) },
        err: { write: (chunk) => err.push(chunk) },
      });
      return { code, out: out.join(''), err: err.join('') };
    };

    const first = await withFlagsFirst(['--json', '--agent', 'a', 'new', 'title after a global flag']);
    expect(first.code, first.err).toBe(0);
    const id = JSON.parse(first.out).id;
    expect(JSON.parse((await cli(['show', id, '--json'])).out).issue.title).toBe('title after a global flag');
    // A title after an ordinary flag is refused loudly rather than emptied.
    expect((await withFlagsFirst(['new', '--scope', 'history', 'a title'])).code).toBe(1);
  });

  it('refuses a check that cannot answer, rather than answering "free"', async () => {
    await cli(['hold', 'src/held.ts']);
    // Four ways of asking nothing, or asking about something this board does not
    // cover. All of them used to answer `free` and exit 0 — the exit code that
    // means a gate may proceed.
    for (const args of [
      ['check', ''],
      ['check', '--files'],
      ['check', '/etc/hosts'],
    ]) {
      const result = await cli(args, 'b');
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.out, args.join(' ')).not.toMatch(/^free:/);
    }
    // And a genuine free file still answers 0.
    expect((await cli(['check', 'src/free.ts'], 'b')).code).toBe(0);
  });

  it('claims a missing issue as NOT FOUND, not as a raw constraint error', async () => {
    const result = await cli(['claim', 'ph-404', '--files', 'src/z.ts']);
    // The locks are taken before the claim is validated, and the foreign key
    // fired first: a stack trace, and exit 1 for what the table calls 2.
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/no such issue: ph-404/);
    expect(result.err).not.toMatch(/FOREIGN KEY/);
    // And no lock was left behind by the attempt.
    expect((await cli(['check', 'src/z.ts'], 'b')).code).toBe(0);
  });

  it('lists every issue, at the CLI, with no cap to discover', async () => {
    const bulk = await cli(['new', 'the first of many', '--json']);
    expect(bulk.code).toBe(0);
    await cli(['new', 'and a second', '--json']);
    // The API-level cap is pinned elsewhere; this is the command an agent runs.
    const listed = JSON.parse((await cli(['list', '--json'])).out);
    expect(listed.issues.length).toBeGreaterThanOrEqual(2);
    expect((await cli(['ready', '--json'])).out).toContain('and a second');
  });

  it('keeps a stray word out of the title when --files takes a list', async () => {
    // `--files a.ts b.ts` used to take `a.ts` as the value and leave `b.ts` as a
    // positional, which on `new` silently became part of the issue TITLE — the
    // documented example in AGENTS.md did not do what it said.
    const filed = JSON.parse((await cli(['new', 'A plain title', '--files', 'src/a.ts', 'src/b.ts', '--json'])).out);
    const shown = JSON.parse((await cli(['show', filed.id, '--json'])).out);
    expect(shown.issue.title).toBe('A plain title');
    expect((await cli(['ready'])).out).toContain('2 free');
  });

  it('sorts ready by priority, not by the order the issues were filed', async () => {
    await cli(['new', 'P3 — cosmetic', '--priority', 'low', '--json']);
    await cli(['new', 'P0 — catastrophic', '--priority', 'critical', '--json']);
    await cli(['new', 'P1 — important', '--priority', 'high', '--json']);
    const { issues } = JSON.parse((await cli(['ready', '--json'])).out);
    expect(issues.map((issue) => issue.priority)).toEqual(['critical', 'high', 'low']);
  });

  /**
   * The failure this pins. A fresh session asked the board what the agents on
   * this repo were doing, was told the board was empty, and the board was not:
   * it had 196 events in it. Kilo ships a built-in tool ALSO called `board_read`,
   * scoped to one session and its task children, so outside a fan-out it reports
   * "no messages" truthfully and knows nothing about this repository. The swarm
   * board could not defend itself from that, because nothing it printed ever said
   * which board it was or where it lived.
   */
  it('says which board it is on a bare `board`, and on `--help`', async () => {
    const bare = await cli([]);
    expect(bare.code).toBe(0);
    // The file it just read. Two boards exist on this machine at once and only
    // one of them is about this repository.
    expect(bare.out).toContain(join(dir, 'board.db'));
    // The distinction, by the name that caused it.
    expect(bare.out).toContain('board_read');
    // AND the live state, so the command that settles the question also answers
    // it: this is a board with things on it, not an empty one.
    expect(bare.out).toMatch(/\d+ (ready|open|claimed)/);

    // `--help` is the other thing a fresh agent reaches for first.
    const help = await cli(['help']);
    expect(help.out).toContain('board_read');
    expect(help.out).toMatch(/different thing/i);
  });

  it('puts a bare `swarm` and a typed `status` in the same state, differently introduced', async () => {
    // The banner is for the invocation where the tool itself is in question. An
    // agent that already typed `status` wants the status, and a parser reading
    // this output should not have to skip a paragraph of prose to find it.
    expect((await cli([])).out).toMatch(/^swarm —/);
    expect((await cli(['status'])).out).not.toMatch(/Kilo's built-in board_read/);
    // Both name the database, so neither can be confused with the other board.
    expect((await cli(['status'])).out).toContain(join(dir, 'board.db'));
  });

  /**
   * The rename is the fix; the prose about the rename is the receipt. Adding
   * `board` back as an alias would pass every test above and restore the exact
   * collision this work exists to remove, so the script name is pinned here
   * instead of being trusted to stay deleted.
   */
  it('has no `board` npm script, so the ambiguous name cannot come back', async () => {
    const scripts = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')).scripts;
    expect(Object.keys(scripts)).toContain('swarm');
    expect(Object.keys(scripts)).not.toContain('board');
    // And nothing in the tracked documentation still teaches the old name.
    const readme = readFileSync(join(import.meta.dirname, '..', '..', 'AGENTS.md'), 'utf8');
    expect(readme).not.toMatch(/npm run board\b/);
  });

  it('keeps Google Tag Manager out of the source HTML', () => {
    const indexHtml = readFileSync(join(import.meta.dirname, '..', '..', 'index.html'), 'utf8');
    expect(indexHtml).not.toContain('googletagmanager');
  });

  it('ranks a live swarm finding above a handoff import of the same priority', async () => {
    // Same priority on purpose: priority is the one signal the filer stated, and
    // it is not what separates these. The import is filed FIRST, so the old
    // tie-break (file order) put it first too and the live finding was buried at
    // the bottom of a fifty-row queue.
    await cli(['new', 'imported mirror', '--priority', 'normal', '--origin', 'HANDOFF.md#1', '--json']);
    await cli(['new', 'imported mirror two', '--priority', 'normal', '--origin', 'HANDOFF.md#2', '--json']);
    const live = JSON.parse((await cli(['new', 'found by a peer', '--priority', 'normal', '--json'])).out);
    const { issues } = JSON.parse((await cli(['ready', '--json'])).out);
    expect(issues[0].id).toBe(live.id);
    // And the flag that takes the whole argument away.
    const onlyLive = JSON.parse((await cli(['ready', '--live', '--json'])).out);
    expect(onlyLive.issues.map((issue) => issue.id)).toEqual([live.id]);
  });

  it('still ranks priority above provenance, because priority is the stated intent', async () => {
    // The opposite order from the test above, and the one that must NOT change:
    // a P0 outranks a normal live finding even though the live one is the
    // swarm's own work. Making `live` sort first would be a different, worse bug.
    await cli(['new', 'P0 from a document', '--priority', 'critical', '--origin', 'HANDOFF.md#1', '--json']);
    const live = JSON.parse((await cli(['new', 'peer finding', '--priority', 'normal', '--json'])).out);
    const { issues } = JSON.parse((await cli(['ready', '--json'])).out);
    expect(issues[0].priority).toBe('critical');
    expect(issues.at(-1).id).toBe(live.id);
  });

  it('puts a startable issue above one another agent is already inside', async () => {
    // The lock is taken FIRST, by somebody else. Filing an issue `--files` a
    // path TAKES that path for the filer, so `new` first and `hold` after
    // produces no contention at all — and the filer's own lock is deliberately
    // not contention, so that mistake leaves this test green against a ranking
    // that does not work.
    await cli(['hold', 'src/shared.ts'], 'other');
    const busy = JSON.parse(
      (await cli(['new', 'contended work', '--priority', 'normal', '--files', 'src/shared.ts', '--json'])).out
    );
    const free = JSON.parse(
      (await cli(['new', 'startable work', '--priority', 'normal', '--files', 'src/mine.ts', '--json'])).out
    );
    const { issues } = JSON.parse((await cli(['ready', '--json'])).out);
    // Filed second, so file order would put the contended one first.
    expect(issues[0].id).toBe(free.id);
    expect(issues.at(-1).id).toBe(busy.id);
  });

  it('reads provenance off the origin grammar, and a live finding is never an import', async () => {
    // The classifier decides what outranks what, so its edges are pinned
    // directly rather than only through a ranking that could hide a mistake.
    // Every real origin the importer writes, and every shape a live finding
    // actually takes.
    for (const origin of [
      'HANDOFF.md#1',
      'HANDOFF.md#65',
      'TEST-FLAKES.md#8',
      'OPEN_PROBLEMS.md#p3-10-orphaned-committed-baselines-2-1-mb',
      // The scope map is what knows the `e2e/` prefix, not the origin — but an
      // origin carrying it must still read as an import, because reading it as
      // `live` is what puts a mirror at the head of the work queue.
      'e2e/OPEN_PROBLEMS.md#p2-an-empty-cdp-capture',
    ]) {
      expect(isImportedOrigin(origin), origin).toBe(true);
    }
    for (const origin of [
      null,
      undefined,
      '',
      'main: 2026-09-28',
      'main: 2026-09-28 operator request',
      'agent-board-init',
      // Near misses that are NOT the importer's grammar.
      'HANDOFF.md',
      'HANDOFF.md#',
      'HANDOFF.md#Not-A-Slug',
      '#1',
    ]) {
      expect(isImportedOrigin(origin), String(origin)).toBe(false);
    }
  });

  it('says how much of the ready queue is imported prose rather than work', async () => {
    // Fifty-six rows in one priority band reads as fifty-six things to do. The
    // table cannot say otherwise: the ORIGIN column is per-row and a reader
    // scanning the top ten never reaches the arithmetic.
    await cli(['new', 'import one', '--priority', 'normal', '--origin', 'HANDOFF.md#1', '--json']);
    await cli(['new', 'import two', '--priority', 'normal', '--origin', 'TEST-FLAKES.md#3', '--json']);
    // The bare filename is what the importer actually writes — `e2e/` belongs to
    // the scope map, not the origin. The path-qualified form is asserted below,
    // because a pattern that only matched the bare one would call it `live`.
    await cli(['new', 'import three', '--priority', 'normal', '--origin', 'OPEN_PROBLEMS.md#p3-thing', '--json']);
    await cli(['new', 'a live finding', '--priority', 'normal', '--json']);

    const human = (await cli(['ready'])).out;
    expect(human).toMatch(/1 live · 3 imported from the handoff documents/);
    expect(human).toMatch(/1 startable now/);

    const { liveCount, importedCount, startableCount, issues } = JSON.parse((await cli(['ready', '--json'])).out);
    expect({ liveCount, importedCount, startableCount }).toEqual({
      liveCount: 1,
      importedCount: 3,
      startableCount: 1,
    });
    // The per-issue flag, so a consumer does not have to re-derive the grammar.
    expect(issues.map((issue) => issue.live)).toEqual([true, false, false, false]);
  });

  it('explains an empty `--live` rather than printing a bare header', async () => {
    await cli(['new', 'import only', '--origin', 'HANDOFF.md#1', '--json']);
    const onlyLive = await cli(['ready', '--live']);
    expect(onlyLive.code).toBe(0);
    expect(onlyLive.out).toMatch(/--live: nothing ready, because all 1 ready issues are handoff imports/);
    // The queue is not empty. Saying "nothing ready" here would be the old lie.
    expect(onlyLive.out).not.toMatch(/^nothing ready/m);
  });

  it('pages the ready queue with `--limit`, and refuses a `--limit` that is not a count', async () => {
    // Fifty-five ready issues, so the default page of 50 reads as a PAGE and not
    // as a board that ran out of work.
    const board = boardFor('a');
    for (let index = 0; index < 55; index += 1) board.createIssue({ title: `queued work ${index}` });
    board.close();
    const page = async (...args) => JSON.parse((await cli(['ready', ...args, '--json'])).out).issues;

    expect(await page()).toHaveLength(50);
    expect(await page('--limit', '1')).toHaveLength(1);
    // A page is the head of the RANKED queue, never a different order.
    expect((await page('--limit', '1'))[0].id).toBe((await page())[0].id);
    // A page larger than the board is still one page, and the whole board.
    expect(await page('--limit', '1000')).toHaveLength(55);

    // Five ways of asking for a page that is not a count. Every one of them used
    // to exit 0 on a silently empty or wrongly sliced queue — `abc` and `0` are
    // `NaN` and `0` to `slice`, and `-1` is a legal slice that drops the LAST
    // row instead of the first. The exit-code table reserves 1 for exactly this,
    // and the empty-page message then told the reader there was no startable
    // work on a board of fifty-five.
    for (const bad of ['abc', '0', '-1', '1.5', '']) {
      const refused = await cli(['ready', '--limit', bad]);
      expect(refused.code, `--limit ${bad}`).toBe(1);
      expect(refused.err, `--limit ${bad}`).toMatch(/--limit needs a positive whole number/);
      expect(refused.out, `--limit ${bad}`).not.toMatch(/nothing ready/);
    }
  });

  it('refuses an unanswerable `--limit` on `list` too, which is its other reader', async () => {
    await cli(['new', 'a filed issue', '--json']);
    // `list` read the flag with the same unvalidated `Number()` and printed an
    // empty board at exit 0: a status report that reports nothing and says the
    // board has no issues in it.
    for (const bad of ['abc', '0', '-1']) {
      const refused = await cli(['list', '--limit', bad]);
      expect(refused.code, `--limit ${bad}`).toBe(1);
      expect(refused.err, `--limit ${bad}`).toMatch(/--limit needs a positive whole number/);
    }
    // And a `--limit` that IS a count still pages the list, and its absence
    // still means the whole board.
    expect(JSON.parse((await cli(['list', '--limit', '1', '--json'])).out).issues).toHaveLength(1);
    expect(JSON.parse((await cli(['list', '--json'])).out).issues).toHaveLength(1);
  });

  it('exits 1 from `check` when a file is taken, so a shell can gate on it', async () => {
    await cli(['hold', 'src/taken.ts']);
    // Asked as a different agent: your own lock is not a conflict with yourself.
    expect((await cli(['check', 'src/taken.ts'], 'b')).code).toBe(1);
    expect((await cli(['check', 'src/taken.ts'])).code).toBe(0);
    expect((await cli(['check', 'src/free.ts'], 'b')).code).toBe(0);
  });

  it('exits 5 when the fixer tries to verify their own fix', async () => {
    const filed = JSON.parse((await cli(['new', 'self-verified fix', '--json'])).out);
    await cli(['claim', filed.id]);
    await cli(['resolve', filed.id]);
    const selfClose = await cli(['close', filed.id]);
    expect(selfClose.code).toBe(5);
    const reviewed = await cli(['close', filed.id, '--verified-by', 'reviewer'], 'b');
    expect(reviewed.code).toBe(0);
  });

  it('does not leave a claim standing when the file lock it needed is refused', async () => {
    const filed = JSON.parse((await cli(['new', 'needs a free file', '--json'])).out);
    await cli(['hold', 'src/taken.ts']);
    const refused = await cli(['claim', filed.id, '--files', 'src/taken.ts'], 'b');
    expect(refused.code).toBe(4);
    expect((await cli(['show', filed.id])).out).toContain('not claimed');
    expect((await cli(['show', filed.id, '--json'])).code).toBe(0);
  });

  it("gives back only its own locks when a claim fails, never another agent's", async () => {
    /**
     * The rollback used to release `held`, which includes files this agent
     * already held before the command ran — holding a file you already hold is
     * not a conflict, so it is not in `acquired` — and it used to pass `force`,
     * which releases every other agent's row on the path too. So this sequence
     * destroyed `a`'s lock on `src/x.ts`, taken before the command started, with
     * a command that only ever FAILED. The worst possible moment to free a file
     * somebody is working in.
     */
    await cli(['hold', 'src/x.ts']);
    const taken = JSON.parse((await cli(['new', 'b claims this first', '--json'], 'b')).out);
    await cli(['claim', taken.id], 'b');

    // `a` tries to claim an issue `b` already holds, naming a file `a` holds.
    const refused = await cli(['claim', taken.id, '--files', 'src/x.ts'], 'a');
    expect(refused.code).toBe(3);
    const stillHeld = JSON.parse((await cli(['check', 'src/x.ts', '--json'], 'b')).out);
    expect(stillHeld.report[0].free).toBe(false);
    expect(stillHeld.report[0].holders.map((holder) => holder.agent_id)).toEqual(['a']);
  });

  it('does release the files it did take when the claim is refused', async () => {
    const issue = JSON.parse((await cli(['new', 'a free file, a taken issue', '--json'])).out);
    const other = JSON.parse((await cli(['new', 'claimed by b', '--json'], 'b')).out);
    await cli(['claim', other.id], 'b');
    const refused = await cli(['claim', other.id, '--files', 'src/fresh.ts'], 'a');
    expect(refused.code).toBe(3);
    const report = JSON.parse((await cli(['check', 'src/fresh.ts', '--json'], 'b')).out);
    expect(report.report[0].free).toBe(true);
    expect(issue.id).toBeTruthy();
  });

  it('refuses to close an issue as the agent that resolved it, with no flag to name another', async () => {
    const filed = JSON.parse((await cli(['new', 'no named verifier', '--json'])).out);
    await cli(['claim', filed.id]);
    await cli(['resolve', filed.id]);
    const selfClose = await cli(['close', filed.id]);
    expect(selfClose.code).toBe(5);
    const named = await cli(['close', filed.id, '--verified-by', 'somebody-else']);
    // The flag is not a way around it: the verifier is whoever runs the command.
    expect(JSON.parse((await cli(['show', filed.id, '--json'])).out).issue.status).toBe('resolved');
    expect(named.code).toBe(5);
    const reviewed = await cli(['close', filed.id], 'b');
    expect(reviewed.code).toBe(0);
  });

  it('tails only new events, so --follow does not reprint the log forever', async () => {
    const { id } = JSON.parse((await cli(['new', 'watched twice', '--json'])).out);
    await cli(['comment', id, 'first comment']);

    const child = spawn(process.execPath, [CLI, 'watch', '--follow', '--dir', dir, '--agent', 'watcher'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let seen = '';
    child.stdout.on('data', (chunk) => {
      seen += chunk;
    });
    const occurrences = (text) => seen.split(text).length - 1;
    const waitFor = async (predicate, ms) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    };

    try {
      expect(await waitFor(() => seen.includes('first comment'), 10_000)).toBe(true);
      await cli(['comment', id, 'second comment'], 'watcher');
      expect(await waitFor(() => seen.includes('second comment'), 10_000)).toBe(true);
      // Several more poll rounds. The cursor used not to move, so a `--follow`
      // reprinted the same first 200 events roughly seventy times a second and
      // on a busier board never showed anything new at all.
      await new Promise((resolve) => setTimeout(resolve, 600));
    } finally {
      child.kill('SIGTERM');
    }
    expect(occurrences('first comment')).toBe(1);
    expect(occurrences('second comment')).toBe(1);
  }, 180_000);

  it('lists what is ready, and nothing that is claimed or blocked', async () => {
    const open = JSON.parse((await cli(['new', 'open work', '--json'])).out);
    const taken = JSON.parse((await cli(['new', 'taken work', '--json'])).out);
    const blocked = JSON.parse((await cli(['new', 'blocked work', '--dep', open.id, '--json'])).out);
    await cli(['claim', taken.id]);
    const ready = JSON.parse((await cli(['ready', '--json'])).out);
    expect(ready.issues.map((issue) => issue.id)).toEqual([open.id]);
    expect(ready.issues.map((issue) => issue.id)).not.toContain(blocked.id);
  });

  it('releases a claim and hands the issue back', async () => {
    const filed = JSON.parse((await cli(['new', 'given up', '--json'])).out);
    await cli(['claim', filed.id, '--files', 'src/given-up.ts']);
    const released = await cli(['release', filed.id]);
    expect(released.code).toBe(0);
    const shown = JSON.parse((await cli(['show', filed.id, '--json'])).out);
    expect(shown.issue.status).toBe('open');
    expect(shown.locks).toHaveLength(0);
  });

  it('reclaims an expired claim by itself, so none of them pile up', async () => {
    // stayed recorded until somebody remembered to run `doctor`, and in four
    // hours across thirteen agents that happened ZERO times, so four of five
    // unreleased claims sat expired on the board the whole time. The pile-up was
    // not the behaviour under test, it was the defect — `expiredClaims` counted
    // how much nobody was maintaining.
    await cli(['new', 'stale one', '--json']);
    const { id } = JSON.parse((await cli(['new', 'claimed by a', '--lease', '1ms', '--json'])).out);
    await cli(['claim', id, '--lease', '1ms']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The very next command is the sweep. Nothing was asked to do it.
    const status = JSON.parse((await cli(['status', '--json'])).out);
    expect(status.expiredClaims).toBe(0);
    expect(status.ready).toBe(2);
    // And it is a real release, not a hidden one: the issue is back on offer
    // and somebody else can take it.
    expect(JSON.parse((await cli(['show', id, '--json'])).out).issue.status).toBe('open');
  });

  it('runs doctor over an orphaned worktree and says what it released', async () => {
    // A real repository, because that is the only way a claim records a
    // worktree path: a directory that is not a checkout has no worktree to
    // lose, and `doctor` finding nothing there would be correct.
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '--quiet'], { cwd: repo });
    const { id } = JSON.parse((await cli(['new', 'orphaned', '--json'], 'a', repo)).out);
    await cli(['claim', id, '--lease', '24h', '--files', 'src/orphan.ts'], 'a', repo);
    await cli(['hold', 'src/orphan-contributor.ts', '--issue', id], 'b');
    rmSync(repo, { recursive: true, force: true });
    const dry = await cli(['doctor', '--dry-run', '--json']);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out).findings.length).toBeGreaterThan(0);
    const fixed = await cli(['doctor'], 'b');
    expect(fixed.code).toBe(4);
    expect(fixed.out).toContain('released');
    expect(fixed.out).toContain('live file locks remain held');
    expect(fixed.out).toContain('src/orphan-contributor.ts by b');
    expect(JSON.parse((await cli(['show', id, '--json'])).out).issue.status).toBe('open');
  });

  it('rejects an unknown command with the usage text', async () => {
    const bad = await cli(['frobnicate']);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('unknown command: frobnicate');
    expect(bad.err).toContain('swarm');
  });

  it('reports what it is being used for, without hand-written SQL', async () => {
    await cli(['new', 'traffic to measure', '--json']);
    await cli(['hold', 'src/traffic.ts']);
    const { code, out } = await cli(['health', '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.total).toBeGreaterThan(0);
    expect(report.locks.taken).toBeGreaterThan(0);
    // The load-bearing part is the SPLIT, not a total: the old shape had one
    // number that added per-command and per-file rows together and called it a
    // share, and that number was published as a finding before it was caught.
    expect(report.activity.perCommandTotal).toBeGreaterThan(0);
    expect(report.activity.perCommand).toHaveProperty('lock.hold');
    expect(report.issues.live).toBeGreaterThanOrEqual(1);
    expect(report).toHaveProperty('idleLive');
    expect(report).not.toHaveProperty('lockShare');
    // The human form says the units out loud, because the whole point is that a
    // reader must not add them.
    const human = (await cli(['health'])).out;
    expect(human).toMatch(/per COMMAND/);
    expect(human).toMatch(/per FILE/);
    expect(human).toMatch(/must not be added together/);
    expect(human).toMatch(/dependencies recorded/);
  });

  it('leaves `doctor` unswept, so `--dry-run` can still answer "what is stale"', async () => {
    // A sweep before every command would make the explicit one decorative: the
    // real sweep would already have run, and `doctor --dry-run` — the command a
    // loop reads to decide what to fix — would report nothing, truthfully and
    // uselessly.
    const repo = join(dir, 'repo2');
    mkdirSync(repo);
    execFileSync('git', ['init', '--quiet'], { cwd: repo });
    const { id } = JSON.parse((await cli(['new', 'will go stale', '--json'], 'a', repo)).out);
    await cli(['claim', id, '--lease', '24h', '--files', 'src/stale.ts'], 'a', repo);
    rmSync(repo, { recursive: true, force: true });

    const dry = await cli(['doctor', '--dry-run', '--json']);
    expect(JSON.parse(dry.out).findings.length).toBeGreaterThan(0);
    // Any OTHER command does sweep, so the difference is the exemption and not
    // the sweep being broken.
    await cli(['status']);
    expect(JSON.parse((await cli(['doctor', '--dry-run', '--json'])).out).findings).toEqual([]);
  });

  it('reports unreadable lease deadlines without releasing them', async () => {
    const a = boardFor('a');
    mkdirSync(a.identity.worktree, { recursive: true });
    const { id } = a.createIssue({ title: 'unreadable deadline', holdFiles: false });
    a.claimIssue(id);
    a.db.prepare('UPDATE claims SET lease_until = ? WHERE issue_id = ?').run('invalid-deadline', id);

    const dead = boardFor('dead');
    const { id: deadId } = dead.createIssue({ title: 'missing worktree evidence', holdFiles: false });
    dead.claimIssue(deadId);
    rmSync(dead.identity.worktree, { recursive: true, force: true });

    const dry = await cli(['doctor', '--dry-run', '--json']);
    expect(dry.code).toBe(0);
    const report = JSON.parse(dry.out);
    expect(report.findings).toMatchObject([
      { kind: 'dead-worktree', issue: deadId, agent: 'dead', worktree: dead.identity.worktree, releaseable: true },
    ]);
    expect(report.anomalies).toEqual([
      {
        kind: 'unreadable-claim-deadline',
        issue: id,
        agent: 'a',
        worktree: a.identity.worktree,
        deadline: 'invalid-deadline',
      },
    ]);
    expect(a.db.prepare('SELECT released_at FROM claims WHERE issue_id = ?').get(id).released_at).toBeNull();
    expect(a.db.prepare('SELECT released_at FROM claims WHERE issue_id = ?').get(deadId).released_at).toBeNull();

    const human = await cli(['doctor', '--dry-run']);
    expect(human.out).toContain('stale release candidate(s)');
    expect(human.out).toContain('rechecked before release');
    expect(human.out).toContain('deadline alone is treated as live');
    expect(human.out).toContain('invalid-deadline');
  });

  it('emits valid JSON for EVERY machine-facing command, driven from the list', async () => {
    const { id } = JSON.parse((await cli(['new', 'json shaped', '--json'])).out);
    await cli(['claim', id, '--files', 'src/json.ts', '--json']);
    /**
     * Driven from a list rather than hand-picked. A previous version of this
     * test named five of the twenty-one commands, so regressing `--json` on any
     * of the other sixteen passed it verbatim — the test's name was a claim
     * about coverage it did not make. `watch` is the one documented exception:
     * it is a stream of lines, and there is no single document for it to be.
     */
    const other = JSON.parse((await cli(['new', 'a second issue', '--json'])).out);
    const invocations = [
      ['init', '--json'],
      ['new', 'another one', '--json'],
      ['list', '--json'],
      ['ready', '--json'],
      ['show', id, '--json'],
      ['claim', id, '--json'],
      ['heartbeat', id, '--json'],
      ['hold', 'src/other.ts', '--json'],
      ['check', 'src/other.ts', '--json'],
      ['comment', id, 'a note on the issue', '--json'],
      ['note', 'a note to the swarm', '--json'],
      ['dep', other.id, id, '--json'],
      ['release', id, '--json'],
      ['unlock', 'src/other.ts', '--json'],
      ['defer', id, '--reason', 'parked for now', '--json'],
      ['reopen', id, '--json'],
      ['claim', id, '--json'],
      ['resolve', id, '--json'],
      ['close', id, '--json'],
      ['status', '--json'],
      ['doctor', '--json'],
      ['export', '--json'],
      ['import', '--dry-run', '--json'],
    ];
    for (const args of invocations) {
      const result = await cli(args, args[0] === 'close' ? 'verifier' : 'a');
      expect(result.code, `${args.join(' ')} exited ${result.code}: ${result.err}`).toBe(0);
      expect(() => JSON.parse(result.out), `${args.join(' ')} printed non-JSON`).not.toThrow();
    }
  }, 180_000);

  it('streams the event log as readable lines for `watch`', async () => {
    const { id } = JSON.parse((await cli(['new', 'watched', '--json'])).out);
    await cli(['comment', id, 'a line the swarm reads']);
    const watched = await cli(['watch']);
    expect(watched.code).toBe(0);
    expect(watched.out).toContain('issue.create');
    expect(watched.out).toContain('a line the swarm reads');
  });

  /**
   * Every word typed must be a word stored, or the board is not telling the
   * truth about what anybody said.
   *
   * `note before --flag after` stored `before`, discarded `--flag after`, and
   * answered `noted — event #12` — exit 0, a sequence number, and a `watch` line
   * carrying a finished-looking sentence that was not the sentence typed. The
   * words were dropped in `parseArgs`, before any board call, so no check on the
   * stored message could ever have caught it.
   *
   * Prose contains `--`, so the repair is a REFUSAL rather than a guess: quote
   * the message, or end the command with a bare `--`. Both of those are pinned
   * here, and the shape is pinned for a GLOBAL flag too — an earlier draft
   * exempted `--json` and `--agent`, which reads right and is wrong: nothing
   * follows a trailing global flag, so the exemption guarded nothing, while
   * `note my finding --json trailing words` drops `trailing words` exactly as
   * silently as any other flag does. An exemption that guards nothing and hides
   * a loss is worse than no exemption.
   */
  it('refuses a note whose words a -- swallowed, instead of storing the half it kept', async () => {
    // The quoted form, and the bare `--` form, both store the WHOLE sentence.
    const quoted = await cli(['note', 'before --flag after', '--json']);
    expect(quoted.code, quoted.err).toBe(0);
    expect(JSON.parse(quoted.out).message).toBe('before --flag after');
    // The helper appends `--dir`/`--agent` LAST, so a bare `--` inside the
    // arguments would swallow them and leave the board with no home. This one puts
    // the flags FIRST, the way the CLI has to be typed for a `--` to be usable.
    const terminated = await (async () => {
      const out = [];
      const err = [];
      const code = await run(['note', '--json', '--dir', dir, '--agent', 'a', '--', 'before --flag after'], {
        cwd: dir,
        out: { write: (chunk) => out.push(chunk) },
        err: { write: (chunk) => err.push(chunk) },
      });
      return { code, out: out.join(''), err: err.join('') };
    })();
    expect(terminated.code, terminated.err).toBe(0);
    expect(JSON.parse(terminated.out).message).toBe('before --flag after');
    // And the unquoted form is refused rather than shortened.
    const split = await cli(['note', 'before', '--flag', 'after', '--json']);
    expect(split.code).toBe(1);
    expect(split.err).toMatch(/dropped, not written/);
    // The refusal must not have written the half it could read.
    expect(JSON.parse((await cli(['watch', '--since', '0', '--json'])).out).events.map((e) => e.message)).toEqual([
      'before --flag after',
      'before --flag after',
    ]);
    // A trailing global flag configures the run and must NOT trip the refusal:
    // nothing follows it, so no word is lost. `note x --json` is legitimate.
    const global = await cli(['note', 'a plain finding here', '--json']);
    expect(global.code, global.err).toBe(0);
    expect(JSON.parse(global.out).message).toBe('a plain finding here');
    // But words AFTER a global flag are the same loss as any other, and an
    // exemption here would have hidden it — this is the case the exemption missed.
    const afterGlobal = await cli(['note', 'a finding', '--json', 'trailing', 'words']);
    expect(afterGlobal.code).toBe(1);
    expect(afterGlobal.err).toMatch(/dropped, not written/);
    // `comment` takes the same prose and gets the same protection.
    const { id } = JSON.parse((await cli(['new', 'split text', '--json'])).out);
    expect((await cli(['comment', id, 'tail', '--flag', 'head'])).code).toBe(1);
    expect((await cli(['comment', id, 'tail --flag head', '--json'])).code).toBe(0);
    expect(JSON.parse((await cli(['show', id, '--json'])).out).events.map((e) => e.message)).toContain(
      'tail --flag head'
    );
  });

  /**
   * Prose in a FLAG takes more than one word, or the flag documents a sentence it
   * cannot hold.
   *
   * `--note`, `--reason` and `--body` were single-token value flags, so
   * `claim ph-1 --note fixed the thing` recorded `fixed` and threw away the rest,
   * with exit 0. The board then held a claim note that read as a complete
   * sentence — `fixed` — and no way for the next agent to know an author had
   * written four words. `--files a.ts b.ts` had exactly this shape once already and
   * was fixed by making the parser learn the documented form, so the documented
   * form here is the same one.
   */
  it('keeps an unquoted --note whole, rather than the first word of it', async () => {
    const { id } = JSON.parse((await cli(['new', 'prose in a flag', '--json'])).out);
    const claimed = await cli(['claim', id, '--note', 'fixed', 'the', 'thing', 'entirely', '--json']);
    expect(claimed.code, claimed.err).toBe(0);
    expect(
      JSON.parse((await cli(['watch', '--since', '0', '--json'])).out).events.find(
        (event) => event.kind === 'claim.acquire'
      ).message
    ).toContain('fixed the thing entirely');
    // Quoting still works, and a later flag still ends the prose.
    expect((await cli(['claim', id, '--note', 'quoted note', '--lease', '30m'])).code).toBe(0);
    // `--reason` and `--body` carry prose through the same path.
    const deferred = await cli(['defer', id, '--reason', 'waiting', 'on', 'ph-9', '--json']);
    expect(deferred.code, deferred.err).toBe(0);
    expect(JSON.parse(deferred.out).status).toBe('deferred');
    expect(JSON.parse((await cli(['show', id, '--json'])).out).issue.defer_reason).toBe('waiting on ph-9');
    const filed = await cli(['new', 'a body in words', '--body', 'several', 'words', 'of', 'body', '--json']);
    expect(filed.code, filed.err).toBe(0);
    expect(JSON.parse((await cli(['show', JSON.parse(filed.out).id, '--json'])).out).issue.body).toBe(
      'several words of body'
    );
  });

  /**
   * The log is longer than one page, and a bare `watch` used to show the wrong
   * end of it.
   *
   * It started at seq 0, printed one 200-event page and stopped. On this
   * repository's real board — 572 events when this was found — that is the
   * first seventeen hours and nothing since, so every `note` an agent had just
   * written was absent from the output. Two agents grepped for their own note
   * text, got nothing, and concluded the note had not landed; it had. One of
   * them reported the cause as ANSI colour, and the output contains no ESC byte
   * at all, so a search for that would have found nothing either.
   *
   * Both halves are pinned here because they are two different mistakes: a bare
   * `watch` has to show the RECENT end (and say it is a window), and an
   * explicit `--since` has to read forward past the first page instead of
   * stopping at 200.
   */
  it('gives a bare `watch` the RECENT end of a log longer than a page, and says so', async () => {
    const board = boardFor('a');
    for (let i = 0; i < 210; i += 1) board.note(`filler note ${i}`);
    board.note('the note the agent is looking for');
    const total = board.lastSeq();
    board.close();
    expect(total).toBeGreaterThan(200);

    const bare = await cli(['watch']);
    expect(bare.code).toBe(0);
    expect(bare.out).toContain('the note the agent is looking for');
    // The window is the one fact the reader cannot see from the lines, so it is
    // said out loud, as a comment a pipeline can drop. The line carries the
    // count SHOWN, the count MATCHED, and the command that reads the rest —
    // `matched` comes from the query, so a header cannot claim a completeness
    // the read did not have.
    expect(bare.out).toMatch(/^# showing the last \d+ of \d+ event\(s\); .*swarm watch --since 0$/m);
    // And it really is the recent end: the first event is not in it.
    expect(bare.out).not.toContain('filler note 0');

    // An explicit read starts where it says and does not stop at one page.
    const whole = await cli(['watch', '--since', '0']);
    expect(whole.out).toContain('filler note 0');
    expect(whole.out).toContain('the note the agent is looking for');
    // Reading from the start is not a window, so it carries no `#` header at
    // all. Asserted on the line START, not on a phrase: a suffix read has no
    // window to describe, and the only `#` this command ever writes is one.
    expect(whole.out).not.toMatch(/^# /m);
  });

  it('exits 2 for an issue that does not exist', async () => {
    const missing = await cli(['show', 'ph-404']);
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/no such issue: ph-404/);
  });

  it('tells an agent which files an issue is about, and whether they are free', async () => {
    await cli(['hold', 'src/context.tsx']);
    const report = JSON.parse((await cli(['check', 'src/context.tsx', 'src/other.ts', '--json'], 'b')).out);
    expect(report.report[0].free).toBe(false);
    expect(report.report[0].holders[0].agent_id).toBe('a');
    expect(report.report[1].free).toBe(true);
  });
});

/**
 * The two halves of `autoSweep` asking about the same row.
 *
 * `autoSweep` renews first and sweeps second, so that a working agent's lease is
 * never the thing that gets reclaimed. That ordering only works if both halves
 * agree on WHICH claim is "mine", and for a while they did not: identity is the
 * git BRANCH, so two agents on one branch in different worktrees share an
 * `agent_id`, and renewal asked about the CALLER's worktree while `doctor` asked
 * about the ROW's. A live agent then extended a dead colleague's lease and
 * released it in the same invocation.
 */
describe('lease renewal when two agents share a branch', () => {
  const openAs = (agentId, worktree) => {
    const board = new Board({
      dir,
      identity: { agentId, kind: 'kilo', worktree, branch: agentId, sessionId: null, pid: 1, meta: {} },
      now: () => clock,
    }).open();
    openBoards.push(board);
    return board;
  };

  it("renews only the claims made from the caller's own worktree", () => {
    const mine = join(dir, 'wt-shared-mine');
    const theirs = join(dir, 'wt-shared-theirs');
    mkdirSync(mine, { recursive: true });
    mkdirSync(theirs, { recursive: true });

    // Both are `agentId: 'feat/shared'`, because the branch is the identity.
    const a = openAs('feat/shared', mine);
    const b = openAs('feat/shared', theirs);
    a.createIssue({ id: 'ph-1', title: 'one' });
    a.claimIssue('ph-1');
    b.createIssue({ id: 'ph-2', title: 'two' });
    b.claimIssue('ph-2');

    // Past the full lease, so "renewed" and "expired" are distinguishable: a
    // lease that is merely ageing is still in the future and would make the
    // assertion below pass for the wrong reason.
    advance(DEFAULT_LEASE_MS + 1000);
    const renewed = a.renewOwnClaims();

    // Exactly one. The other worktree's claim is not this agent's to extend, and
    // renewing it is what let the sweep below take a live lease away.
    expect(renewed).toEqual(['ph-1']);
    const leases = new Map(
      a.db
        .prepare('SELECT issue_id, lease_until FROM claims WHERE released_at IS NULL')
        .all()
        .map((r) => [r.issue_id, r.lease_until])
    );
    expect(Date.parse(leases.get('ph-1'))).toBeGreaterThan(clock);
    expect(Date.parse(leases.get('ph-2'))).toBeLessThan(clock);
  });

  it('does not renew a same-branch lock from a different worktree', () => {
    const mine = join(dir, 'wt-lock-owner');
    const theirs = join(dir, 'wt-lock-peer');
    mkdirSync(mine, { recursive: true });
    mkdirSync(theirs, { recursive: true });

    const a = openAs('feat/shared-locks', mine);
    const b = openAs('feat/shared-locks', theirs);
    a.holdFiles(['src/worktree-scoped-lock.ts']);
    a.db
      .prepare('UPDATE file_locks SET expires_at = ? WHERE path = ? AND agent_id = ?')
      .run('not-a-date', 'src/worktree-scoped-lock.ts', 'feat/shared-locks');

    advance(DEFAULT_LEASE_MS + 1000);
    expect(b.renewOwnLocks()).toEqual([]);
    const after = a.db
      .prepare('SELECT expires_at FROM file_locks WHERE path = ? AND agent_id = ?')
      .get('src/worktree-scoped-lock.ts', 'feat/shared-locks').expires_at;
    expect(after).toBe('not-a-date');
    expect(b.unreadableLeaseDeadlines()).toEqual([
      {
        kind: 'unreadable-lock-deadline',
        path: 'src/worktree-scoped-lock.ts',
        agent: 'feat/shared-locks',
        worktree: mine,
        deadline: 'not-a-date',
      },
    ]);

    expect(a.renewOwnLocks()).toEqual(['src/worktree-scoped-lock.ts']);
    expect(
      Date.parse(
        a.db
          .prepare('SELECT expires_at FROM file_locks WHERE path = ? AND agent_id = ?')
          .get('src/worktree-scoped-lock.ts', 'feat/shared-locks').expires_at
      )
    ).toBeGreaterThan(clock);
  });

  it('does not release a lock renewed after doctor observed its expired deadline', () => {
    const ownerWorktree = join(dir, 'wt-lock-race-owner');
    const sweeperWorktree = join(dir, 'wt-lock-race-sweeper');
    mkdirSync(ownerWorktree, { recursive: true });
    mkdirSync(sweeperWorktree, { recursive: true });

    const owner = openAs('feat/lock-race', ownerWorktree);
    const sweeper = openAs('feat/sweeper', sweeperWorktree);
    owner.holdFiles(['src/renewed-during-sweep.ts']);
    advance(DEFAULT_LEASE_MS + 1);

    const releaseFiles = sweeper.releaseFiles.bind(sweeper);
    sweeper.releaseFiles = (...args) => {
      // Model another process renewing after doctor selected its stale row but
      // before the sweep's release transaction begins.
      expect(owner.renewOwnLocks()).toEqual(['src/renewed-during-sweep.ts']);
      return releaseFiles(...args);
    };

    expect(sweeper.doctor()).toEqual([]);

    const lock = owner.db
      .prepare('SELECT expires_at, released_at FROM file_locks WHERE path = ? AND agent_id = ?')
      .get('src/renewed-during-sweep.ts', 'feat/lock-race');
    expect(Date.parse(lock.expires_at)).toBeGreaterThan(clock);
    expect(lock.released_at).toBeNull();
  });

  it('renews claims and file locks in one transaction before sweeping', () => {
    const ownerWorktree = join(dir, 'wt-atomic-renew-owner');
    const sweeperWorktree = join(dir, 'wt-atomic-renew-sweeper');
    mkdirSync(ownerWorktree, { recursive: true });
    mkdirSync(sweeperWorktree, { recursive: true });
    const owner = openAs('feat/atomic-renew', ownerWorktree);
    const sweeper = openAs('feat/atomic-renew-sweeper', sweeperWorktree);
    sweeper.db.exec('PRAGMA busy_timeout=0');
    const { id } = owner.createIssue({ title: 'renew both leases together' });
    owner.claimIssue(id);
    owner.holdFiles(['src/atomic-renew.ts']);
    advance(DEFAULT_LEASE_MS + 1);

    const transactionStates = [];
    const renewClaims = owner.renewOwnClaims.bind(owner);
    const renewLocks = owner.renewOwnLocks.bind(owner);
    owner.renewOwnClaims = (options) => {
      transactionStates.push(owner.db.isTransaction);
      const renewed = renewClaims(options);
      // A concurrent doctor must not reclaim the expired lock in the interval
      // after its claim is renewed but before the lock renewal runs.
      expect(() => sweeper.doctor()).toThrow();
      return renewed;
    };
    owner.renewOwnLocks = (options) => {
      transactionStates.push(owner.db.isTransaction);
      return renewLocks(options);
    };

    const result = owner.autoSweep();

    expect(transactionStates).toEqual([true, true]);
    expect(result.renewed).toEqual([id]);
    expect(result.renewedFiles).toEqual(['src/atomic-renew.ts']);
    expect(result.released).toEqual([]);
    expect(sweeper.doctor()).toEqual([]);
  });

  it('renews a lock without a claim and starts its lease after the write-lock wait', () => {
    const ownerWorktree = join(dir, 'wt-lock-only-renew-owner');
    mkdirSync(ownerWorktree, { recursive: true });
    const owner = openAs('feat/lock-only-renew', ownerWorktree);
    owner.holdFiles(['src/lock-only-renew.ts']);
    const originalDeadline = owner.db
      .prepare('SELECT expires_at FROM file_locks WHERE path = ?')
      .get('src/lock-only-renew.ts').expires_at;
    advance(DEFAULT_LEASE_MS / 2 + 1);

    const transaction = owner.transaction.bind(owner);
    owner.transaction = (fn) =>
      transaction(() => {
        advance(5_000);
        return fn();
      });

    const result = owner.autoSweep();
    const renewedDeadline = owner.db
      .prepare('SELECT expires_at FROM file_locks WHERE path = ?')
      .get('src/lock-only-renew.ts').expires_at;

    expect(result.renewed).toEqual([]);
    expect(result.renewedFiles).toEqual(['src/lock-only-renew.ts']);
    expect(Date.parse(renewedDeadline)).toBe(clock + DEFAULT_LEASE_MS);
    expect(Date.parse(renewedDeadline)).toBeGreaterThan(Date.parse(originalDeadline));
  });

  it('uses the same supplied timestamp to evaluate locks and claims', () => {
    const ownerWorktree = join(dir, 'wt-doctor-clock-owner');
    mkdirSync(ownerWorktree, { recursive: true });
    const owner = openAs('feat/doctor-clock', ownerWorktree);
    owner.holdFiles(['src/doctor-clock.ts'], { leaseMs: 60_000 });

    const findings = owner.doctor({ at: clock + 60_001, dryRun: true });

    expect(findings.map((finding) => finding.path)).toEqual(['src/doctor-clock.ts']);
  });

  it('does not release a claim renewed after doctor observed its expired deadline', () => {
    const ownerWorktree = join(dir, 'wt-claim-race-owner');
    const sweeperWorktree = join(dir, 'wt-claim-race-sweeper');
    mkdirSync(ownerWorktree, { recursive: true });
    mkdirSync(sweeperWorktree, { recursive: true });

    const owner = openAs('feat/claim-race', ownerWorktree);
    const sweeper = openAs('feat/claim-sweeper', sweeperWorktree);
    const { id } = owner.createIssue({ title: 'renew during sweep' });
    owner.claimIssue(id);
    advance(DEFAULT_LEASE_MS + 1);

    const releaseClaim = sweeper.releaseClaim.bind(sweeper);
    sweeper.releaseClaim = (...args) => {
      // Model another process renewing after doctor selected its stale row but
      // before the sweep's claim-release transaction begins.
      expect(owner.renewOwnClaims()).toEqual([id]);
      return releaseClaim(...args);
    };

    expect(sweeper.doctor()).toEqual([]);

    const claim = owner.db.prepare('SELECT lease_until, released_at FROM claims WHERE issue_id = ?').get(id);
    expect(Date.parse(claim.lease_until)).toBeGreaterThan(clock);
    expect(claim.released_at).toBeNull();
    expect(owner.getIssue(id).status).toBe('claimed');
  });

  it("still releases the dead worktree's claim, and keeps the live one", () => {
    // The other half of the contract, and the reason the ordering exists:
    // scoping renewal must not make a dead colleague's claim immortal, AND a
    // live agent's own claim must survive a sweep it triggered itself.
    const mine = join(dir, 'wt-live');
    const gone = join(dir, 'wt-dead');
    mkdirSync(mine, { recursive: true });
    mkdirSync(gone, { recursive: true });
    const a = openAs('feat/x', mine);
    const b = openAs('feat/x', gone);
    a.createIssue({ id: 'ph-1', title: 'one' });
    a.claimIssue('ph-1');
    b.createIssue({ id: 'ph-2', title: 'two' });
    b.claimIssue('ph-2');

    rmSync(gone, { recursive: true, force: true });
    const sweep = a.autoSweep();

    expect(sweep.renewed).toEqual([]);
    expect(sweep.released.map((f) => f.issue)).toEqual(['ph-2']);
    expect(sweep.released[0].kind).toBe('dead-worktree');
    // The survivor is the whole point of renewing before sweeping.
    expect(a.db.prepare('SELECT COUNT(*) n FROM claims WHERE released_at IS NULL').get().n).toBe(1);
  });

  it('keeps renewing a claim that recorded no worktree', () => {
    // A claim written before a worktree was known must not be converted into a
    // silent 45-minute countdown by the scoping above.
    const mine = join(dir, 'wt-nullcase');
    mkdirSync(mine, { recursive: true });
    const a = openAs('feat/y', mine);
    a.createIssue({ id: 'ph-1', title: 'one' });
    a.claimIssue('ph-1');
    a.db.prepare('UPDATE claims SET worktree = NULL WHERE issue_id = ?').run('ph-1');

    advance(DEFAULT_LEASE_MS * 0.75);
    expect(a.renewOwnClaims()).toEqual(['ph-1']);
  });
});

/**
 * A sweep reclaims what has lapsed. It does not take anything from a live holder.
 *
 * This is the multi-holder case, and it is the one every existing test missed:
 * all of them use one agent per path, so the guard that matters is never the one
 * under load. Two live rows for one path are schema-legal — the key is
 * `(path, agent_id)` — and arise without any `--force` from the ordinary
 * 45-minute-gap sequence, so the test builds exactly that.
 */
describe('doctor with two holders of one path', () => {
  /**
   * Two agents, two worktrees that EXIST, one file.
   *
   * The worktrees have to exist on disk: `identityFor` points each agent at
   * `wt-<id>`, and `doctor` reads a missing worktree as "dead agent", so a
   * fixture that skips the directories has every claim swept before the lock
   * question is even reached.
   */
  const twoHolders = (aLeaseMs, bLeaseMs) => {
    mkdirSync(join(dir, 'wt-a'), { recursive: true });
    mkdirSync(join(dir, 'wt-b'), { recursive: true });
    const a = boardFor('a');
    const b = boardFor('b');
    a.createIssue({ id: 'ph-1', title: 'one' });
    a.claimIssue('ph-1');
    b.createIssue({ id: 'ph-2', title: 'two' });
    b.claimIssue('ph-2');
    const path = 'src/contested.ts';
    a.holdFiles([path], { issueId: 'ph-1', leaseMs: aLeaseMs });
    advance(aLeaseMs + 1000); // A's lock has lapsed, so `liveLocks` drops it
    b.holdFiles([path], { issueId: 'ph-2', leaseMs: bLeaseMs });
    return { a, b, path };
  };

  const rowsFor = (board, path) =>
    board.db.prepare('SELECT agent_id, released_at FROM file_locks WHERE path = ? ORDER BY agent_id').all(path);

  it('releases the lapsed row and leaves the live holder alone', () => {
    const { a, path } = twoHolders(60_000, 45 * 60 * 1000);
    // Asserted on the TABLE, not on `liveLocks` — which excludes an expired row
    // by definition, so it cannot show that the row still exists.
    expect(rowsFor(a, path)).toEqual([
      { agent_id: 'a', released_at: null },
      { agent_id: 'b', released_at: null },
    ]);

    const lockFindings = a.doctor().filter((f) => f.path);
    expect(lockFindings.map((f) => f.agent)).toEqual(['a']);
    // A's stale row is gone. B's is not, and B still holds the file.
    expect(rowsFor(a, path)).toEqual([
      { agent_id: 'a', released_at: expect.any(String) },
      { agent_id: 'b', released_at: null },
    ]);
    expect(a.liveLocks().map((l) => l.agent_id)).toEqual(['b']);
    // The file is still not takeable. A sweep reclaims; it does not hand over.
    expect(() => a.holdFiles([path])).toThrow(/held by/);
  });

  it('still collects a second holder once that one lapses too', () => {
    // The fix must not turn `doctor` into a one-row sweep. Each expired row is
    // its own finding, so a genuinely stale second holder is still reclaimed.
    const { a, b, path } = twoHolders(60_000, 60_000);
    // B's lease is still running here; A's has just lapsed.
    expect(a.liveLocks().map((l) => l.agent_id)).toEqual(['b']);

    advance(60_001);
    const lockFindings = a.doctor().filter((f) => f.path);
    expect(lockFindings.map((f) => f.agent).sort()).toEqual(['a', 'b']);
    expect(rowsFor(a, path).every((r) => r.released_at !== null)).toBe(true);
    // Nobody holds it, so it is takeable again — the sweep is not merely refusing.
    expect(() => a.holdFiles([path])).not.toThrow();
  });

  it('deletes pairings only for the holder it released', () => {
    // `releaseFiles` deletes `issue_locks` for `(path, agent_id)`, so a forced
    // sweep also erased the LIVE holder's attribution: its `swarm show` reported
    // `files: none locked` for a file it was holding.
    const { a, path } = twoHolders(60_000, 45 * 60 * 1000);
    a.doctor();
    expect(a.db.prepare('SELECT issue_id FROM issue_locks WHERE path = ? ORDER BY issue_id').all(path)).toEqual([
      { issue_id: 'ph-2' },
    ]);
  });
});

/**
 * The file this suite imports must be a TEXT file.
 *
 * Two raw NUL bytes were committed inside template literals in `db.mjs`, where
 * backticks had been replaced by \x00. Nothing caught it: the result is valid
 * JavaScript, every test in this file passed, `tsc` passed, and `build` passed.
 * The cost was that every TEXT tool — `file`, the read tool, `grep`, diff — reads
 * the board's central file as binary, which is how it went unnoticed until an
 * agent could not read the file it needed to change.
 *
 * Nothing can assert this behaviourally, because `\0` and a raw NUL are the same
 * string: restoring both raw bytes leaves all 127 tests green. That was measured
 * before this case existed. So it is asserted at the byte level, which is the
 * only level at which the difference is visible.
 *
 * `.gitattributes` sets `text=auto`, whose binary sniffing keys on exactly this
 * byte — so a NUL arriving through any normal git path is what let one in.
 */
describe('the board module is a text file', () => {
  const DB_MODULE = resolve(process.cwd(), 'scripts/lib/agent-board/db.mjs');

  it('contains no NUL byte', () => {
    const bytes = readFileSync(DB_MODULE);
    const at = bytes.indexOf(0);
    expect(at, `a NUL byte at offset ${at} makes every text tool read this file as binary`).toBe(-1);
  });

  it('uses the escape, not the raw byte, where a NUL is meant', () => {
    // Pins the intent rather than the absence alone: the composite lock key
    // joins path and agent_id with a NUL, which is the one byte a POSIX path
    // cannot contain, so a path can never be made to impersonate another pair.
    const source = readFileSync(DB_MODULE, 'utf8');
    expect(source).toContain('${lock.path}\\0${lock.agent_id}');
  });
});
