import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ALLOWED_GIT_COMMANDS,
  attributionOf,
  call,
  classifyCandidate,
  extractCandidates,
  namesCodePositively,
  SYNC_MERGE,
  reconcileRows,
  reconcileToCsv,
  trailerCodes,
  urlBaseWords,
} from '../lib/reconcile-report.mjs';
import { INCOMPLETE_EXIT_CODE, realGit, run } from '../king-reconcile-report.mjs';

// The real-git describe at the end makes throwaway repositories and spawns a few git processes per test, so this file is
// bounded by spawn cost, not computation (see suite-budgets.test.mjs).
vi.setConfig({ testTimeout: 30_000 });

/**
 * An in-memory model of the few read-only git commands the tool may issue. Commits are created in order, so
 * `index` doubles as "newer than". It records every command so a test can prove nothing outside the allowlist ran.
 */
function fakeRepo() {
  const commits = new Map(); // sha -> { parents, subject, index }
  const others = new Map(); // sha -> type (tree, blob)
  const refs = {}; // name -> sha
  let shallow = false;
  let failing = null; // predicate(args) => true makes the command fail with status 128
  const log = [];
  // Model the final trailer paragraph for the formats used by the report.
  const trailers = (body) => {
    const paragraph =
      body
        .trimEnd()
        .split(/\n\s*\n/)
        .at(-1) ?? '';
    return paragraph
      .split('\n')
      .filter((line) => /^[A-Za-z0-9-]+:[ \t]*/.test(line))
      .join('\n');
  };
  const full = (c) => c;
  const ancestors = (sha) => {
    const seen = new Set();
    const stack = [sha];
    while (stack.length) {
      const s = stack.pop();
      if (seen.has(s)) continue;
      seen.add(s);
      for (const p of commits.get(s)?.parents ?? []) stack.push(p);
    }
    return seen;
  };
  const git = (args) => {
    log.push(args);
    if (failing?.(args)) return { status: 128, stdout: '', stderr: 'fatal: injected' };
    const [cmd, ...rest] = args;
    if (cmd === 'rev-parse' && rest[0] === '--is-shallow-repository') return { status: 0, stdout: `${shallow}\n` };
    if (cmd === 'rev-parse' && rest[0]?.startsWith('--disambiguate=')) {
      const prefix = rest[0].slice('--disambiguate='.length);
      const all = [...commits.keys(), ...others.keys()].filter((s) => s.startsWith(prefix)).sort();
      return { status: 0, stdout: all.map((s) => `${s}\n`).join('') };
    }
    if (cmd === 'rev-parse' && rest[0] === '--verify') {
      const name = rest[rest.length - 1];
      return refs[name] ? { status: 0, stdout: `${refs[name]}\n` } : { status: 1, stdout: '' };
    }
    if (cmd === 'cat-file' && rest[0] === '-t') {
      const t = commits.has(rest[1]) ? 'commit' : others.get(rest[1]);
      return t ? { status: 0, stdout: `${t}\n` } : { status: 128, stdout: '' };
    }
    if (cmd === 'merge-base' && rest[0] === '--is-ancestor') {
      const [a, ref] = [rest[1], rest[2]];
      const tip = refs[ref] ?? (commits.has(ref) ? ref : undefined); // a ref name or a commit
      if (!tip || !commits.has(a)) return { status: 128, stdout: '' };
      return { status: ancestors(tip).has(a) ? 0 : 1, stdout: '' };
    }
    if (cmd === 'log' && rest.includes('--first-parent')) {
      // Real git applies the first-parent walk before an ancestry-path cut and then returns almost nothing, so the
      // fake does not pretend to model that combination: the real-git tests below are the ones that know it.
      if (rest.includes('--ancestry-path')) return { status: 129, stdout: '', stderr: 'fake git: unsupported' };
      const [sha, ref] = rest[rest.length - 1].split('..');
      const chain = [];
      for (let c = refs[ref]; c; c = commits.get(c).parents[0]) chain.push(c);
      const excluded = ancestors(sha);
      const line = chain.filter((c) => !excluded.has(c)).reverse(); // `sha..ref` along the first parents, oldest first
      return {
        status: 0,
        stdout: line.map((c) => `${c}\t${commits.get(c).parents.join(' ')}\t${commits.get(c).subject}\n`).join(''),
      };
    }
    if (cmd === 'log' && rest.includes('-1')) {
      const sha = rest[rest.length - 1];
      if (!commits.has(sha)) return { status: 128, stdout: '' };
      const { subject, body } = commits.get(sha);
      const message = rest.some((arg) => arg.includes('%(trailers:')) ? trailers(body) : body;
      return { status: 0, stdout: `${subject}\x1f${message}\n` };
    }
    if (cmd === 'log' && rest.some((r) => r.startsWith('--grep='))) {
      const ref = rest[0];
      if (!refs[ref]) return { status: 128, stdout: '' };
      // Like git, --grep looks at the WHOLE message (subject and body); several --grep are OR-ed.
      const fixed = rest.includes('--fixed-strings');
      const patterns = rest
        .filter((r) => r.startsWith('--grep='))
        .map((r) => (fixed ? r.slice(7) : new RegExp(r.slice(7), 'i')));
      const matches = (message) =>
        patterns.some((pat) => (typeof pat === 'string' ? message.includes(pat) : pat.test(message)));
      const limit = Number(rest[rest.indexOf('-n') + 1]) || Infinity;
      const hits = [...ancestors(refs[ref])]
        .filter((c) => matches(`${commits.get(c).subject}\n\n${commits.get(c).body}`))
        .sort((x, y) => commits.get(y).index - commits.get(x).index)
        .slice(0, limit);
      const format = rest[rest.indexOf('--format=%H%x09%s') >= 0 ? rest.indexOf('--format=%H%x09%s') : -1];
      return {
        status: 0,
        stdout: hits
          .map((c) =>
            format
              ? `${c}\t${commits.get(c).subject}\n`
              : `${c}\x1f${commits.get(c).subject}\x1f${rest.some((arg) => arg.includes('%(trailers:')) ? trailers(commits.get(c).body) : commits.get(c).body}\x1e\n`
          )
          .join(''),
      };
    }
    return { status: 129, stdout: '', stderr: `fake git: unsupported ${args.join(' ')}` };
  };
  return {
    git,
    log,
    commit(sha, parents, subject, body = '') {
      commits.set(sha, { parents, subject, body, index: commits.size });
      return sha;
    },
    other(sha, type) {
      others.set(sha, type);
    },
    ref(name, sha) {
      refs[name] = sha;
    },
    setShallow(v) {
      shallow = v;
    },
    failWhen(p) {
      failing = p;
    },
    full,
  };
}

const HEX = (n, c = 'a') => c.repeat(n);
const A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const B = 'b1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const C = 'c1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const M = 'd1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const D = 'e1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const X = 'f1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const REFS = ['origin/main', 'mirror/main'];

/**
 *  root(A) <- feature(B) <- merge(M) [origin/main]        merge M = Merge task/pework-7 (parents A, B)
 *  side(C) is on a branch only; D is a landed commit with a rebased twin elsewhere
 */
function world() {
  const r = fakeRepo();
  r.commit(A, [], 'root');
  r.commit(B, [A], 'feat: thing (PEWORK-7)');
  r.commit(M, [A, B], 'Merge task/pework-7-thing into main');
  r.commit(C, [A], 'wip on a side branch (PEWORK-9)');
  r.ref('origin/main', M);
  r.ref('mirror/main', M);
  return r;
}

describe('extractCandidates', () => {
  it('finds 9-40 character hex words, once each, sorted, and ignores shorter, longer and embedded runs', () => {
    const text = `landed ${A.slice(0, 9)} and ${A.slice(0, 9)} also ${B} but not abc12345 nor ${HEX(41)} or x${C.slice(0, 12)}y`;
    expect(extractCandidates(text)).toEqual([A.slice(0, 9), B].sort());
  });
  it('ignores every group of a UUID, so a chat id is not mistaken for a commit', () => {
    const uuid = 'a54aabc2-ebd6-4955-9cef-f826958dcaf5';
    expect(extractCandidates(`Chat ${uuid} landed ${B}`)).toEqual([B]);
    expect(extractCandidates(`Chat ${uuid.toUpperCase()} only`)).toEqual([]);
    expect(extractCandidates(`${A.slice(0, 12)}-aaaa-bbbb`)).toEqual([A.slice(0, 12)]);
  });
  it('is case-insensitive about the match but returns lower case, and handles empty and non-string input', () => {
    expect(extractCandidates(A.slice(0, 12).toUpperCase())).toEqual([A.slice(0, 12)]);
    expect(extractCandidates('')).toEqual([]);
    expect(extractCandidates(undefined)).toEqual([]);
    expect(extractCandidates(42)).toEqual([]);
  });
});

describe('classifyCandidate', () => {
  it('a commit that is an ancestor of origin/main is landed, with the merge that introduced it and its subject', () => {
    const r = world();
    expect(classifyCandidate(B, r.git, REFS)).toMatchObject({
      classification: 'landed',
      commit: B,
      landedOn: ['origin/main', 'mirror/main'],
      introducedBy: { sha: M, subject: 'Merge task/pework-7-thing into main' },
      subject: 'feat: thing (PEWORK-7)',
    });
  });

  it('an abbreviated SHA resolves to the one commit it names', () => {
    const r = world();
    expect(classifyCandidate(B.slice(0, 9), r.git, REFS)).toMatchObject({ classification: 'landed', commit: B });
  });

  it('a commit reachable only from a side branch is on-branch-only, never landed', () => {
    const r = world();
    expect(classifyCandidate(C, r.git, REFS)).toMatchObject({
      classification: 'on-branch-only',
      landedOn: [],
      commit: C,
    });
  });

  it('a commit on the mirror only is landed-mirror-only: work that exists only on the mirror must be visible', () => {
    const r = world();
    r.commit(D, [M], 'mirror only (PEWORK-8)');
    r.ref('mirror/main', D);
    expect(classifyCandidate(D, r.git, REFS)).toMatchObject({
      classification: 'landed-mirror-only',
      landedOn: ['mirror/main'],
    });
  });

  it('a commit on the first-parent line of origin/main landed as itself: it is not credited to the next merge after it', () => {
    const r = world();
    r.commit(D, [M], 'direct commit (PEWORK-5)');
    r.commit(X, [D, C], 'Merge task/pework-9-side into main');
    r.ref('origin/main', X);
    r.ref('mirror/main', X);
    expect(classifyCandidate(D, r.git, REFS)).toMatchObject({ classification: 'landed', introducedBy: null });
    expect(classifyCandidate(M, r.git, REFS)).toMatchObject({ classification: 'landed', introducedBy: null });
  });

  it('a commit that reached main through a side branch is credited to the merge INTO main, not to a sync merge on the side branch', () => {
    const r = world();
    const S1 = '5151515151515151515151515151515151515151';
    const S2 = '5252525252525252525252525252525252525252';
    const M2 = '5353535353535353535353535353535353535353';
    r.commit(S1, [M], 'work on a feature (PEWORK-30)');
    r.commit(S2, [S1, M], 'Merge current main into the feature branch');
    r.commit(M2, [M, S2], 'Merge task/pework-30-feature into main');
    r.ref('origin/main', M2);
    r.ref('mirror/main', M2);
    expect(classifyCandidate(S1, r.git, REFS)).toMatchObject({ classification: 'landed', introducedBy: { sha: M2 } });
  });

  it('a commit that is the tip of origin/main itself is landed with no merge (a fast-forward)', () => {
    const r = world();
    const out = classifyCandidate(M, r.git, REFS);
    expect(out).toMatchObject({ classification: 'landed', introducedBy: null });
  });

  it('credits the first merge that contains the commit, wherever it sits on a first-parent line of 1 to 12 commits', () => {
    const sha = (n) => n.toString(16).padStart(40, '0');
    for (let length = 1; length <= 12; length++) {
      for (let at = 0; at < length; at++) {
        // root <- line[0] <- line[1] <- ... ; the side commit hangs off the root and is merged in at line[at].
        const r = fakeRepo();
        const root = sha(1);
        const side = sha(2);
        r.commit(root, [], 'root');
        r.commit(side, [root], 'side work');
        let previous = root;
        let merge = null;
        for (let i = 0; i < length; i++) {
          const id = sha(100 + i);
          if (i === at) {
            r.commit(id, [previous, side], `Merge side at ${i}`);
            merge = id;
          } else r.commit(id, [previous], `line ${i}`);
          previous = id;
        }
        r.ref('origin/main', previous);
        r.ref('mirror/main', previous);
        expect(classifyCandidate(side, r.git, REFS), `length ${length}, merged at ${at}`).toMatchObject({
          classification: 'landed',
          introducedBy: { sha: merge },
        });
      }
    }
  });

  it('a hex word that names no object is not-found; one that names a tree is not-a-commit', () => {
    const r = world();
    r.other(X, 'tree');
    expect(classifyCandidate('9a9a9a9a9a9a', r.git, REFS)).toMatchObject({ classification: 'not-found' });
    expect(classifyCandidate(X.slice(0, 10), r.git, REFS)).toMatchObject({ classification: 'not-a-commit' });
  });

  it('an abbreviation that matches two commits is ambiguous and is never resolved, whatever the first would say', () => {
    const r = world();
    r.commit('a1b2c3d4eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', [A], 'twin');
    const out = classifyCandidate('a1b2c3d4e', r.git, REFS);
    expect(out.classification).toBe('ambiguous');
    expect(out.candidates).toEqual([A, 'a1b2c3d4eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'].sort());
    expect(out.commit).toBeUndefined();
  });

  it('a long all-digit token no object has is a CI run id: not-a-sha, after one lookup that finds nothing', () => {
    const r = world();
    expect(classifyCandidate('48986694693', r.git, REFS)).toMatchObject({
      classification: 'not-a-sha',
      detail: 'ci-run-id',
    });
    expect(r.log).toEqual([['rev-parse', '--disambiguate=48986694693']]);
  });

  it('an all-digit token that IS a commit prefix is classified as that commit, never discarded as a run id', () => {
    const r = world();
    r.commit('48986694693aaaaaaaaaaaaaaaaaaaaaaaaaaaa', [M], 'digits-only prefix (PEWORK-4)');
    r.ref('origin/main', '48986694693aaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(classifyCandidate('48986694693', r.git, REFS)).toMatchObject({ classification: 'landed' });
  });

  it('a 9-digit all-digit token can still be a commit, so git is asked', () => {
    const r = world();
    r.commit('123456789abcdef0123456789abcdef012345678', [A], 'digits first');
    expect(classifyCandidate('123456789', r.git, REFS)).toMatchObject({ classification: 'on-branch-only' });
  });

  it('a git failure while resolving is inconclusive with the reason, never not-found', () => {
    const r = world();
    r.failWhen((args) => args[0] === 'merge-base');
    expect(classifyCandidate(B, r.git, REFS)).toMatchObject({ classification: 'inconclusive' });
    const r2 = world();
    r2.failWhen((args) => args[0] === 'rev-parse');
    expect(classifyCandidate(B, r2.git, REFS).classification).toBe('inconclusive');
  });

  it('a git runner that throws is inconclusive too', () => {
    expect(
      classifyCandidate(
        B,
        () => {
          throw new Error('spawn failed');
        },
        REFS
      )
    ).toMatchObject({ classification: 'inconclusive', detail: 'spawn failed' });
  });

  it('a ref that does not exist yields a clear inconclusive, not a silent not-landed', () => {
    const r = world();
    expect(classifyCandidate(B, r.git, ['origin/main', 'nowhere/main'])).toMatchObject({
      classification: 'inconclusive',
    });
  });
});

describe('reconcileRows', () => {
  const rows = () => [
    { code: 'PEWORK-7', state: 'Proposed', evidence: `merged as ${B.slice(0, 12)}` },
    { code: 'PEWORK-9', state: 'Proposed', evidence: `branch tip ${C}` },
    { code: 'PEWORK-12', state: 'Proposed', evidence: 'CI run 48986694693 only' },
    { code: 'PEWORK-3', state: 'Proposed', evidence: `lost 8e8e8e8e8e8e` },
    { code: 'PEWORK-13', state: 'Review', evidenceWords: [A.slice(0, 10), 'zz'] },
    { code: 'PEWORK-14', state: 'Proposed', evidence: 'no commit at all' },
  ];

  it('gives each row a verdict: landed, not-landed, no-candidates, and sorts rows by card number', () => {
    const r = world();
    const report = reconcileRows({ rows: rows() }, r.git);
    expect(report.rows.map((x) => [x.code, x.verdict])).toEqual([
      ['PEWORK-3', 'not-landed'],
      ['PEWORK-7', 'landed'],
      ['PEWORK-9', 'not-landed'],
      ['PEWORK-12', 'no-candidates'],
      // A is in history but its subject ("root") names no card: ancestry alone is not delivery.
      ['PEWORK-13', 'landed-unattributed'],
      ['PEWORK-14', 'no-candidates'],
    ]);
    expect(report.counts).toMatchObject({
      rows: 6,
      landed: 1,
      'landed-unattributed': 1,
      'not-landed': 2,
      'no-candidates': 2,
    });
  });

  it('a row whose evidence SHA is not an ancestor but whose card code appears in a landed commit subject is possibly-landed, with the hit shown', () => {
    const r = world();
    r.commit(D, [M], 'feat: reimplemented after rebase (PEWORK-9)');
    r.commit(X, [M, D], 'Merge task/pework-9-redo into main');
    r.ref('origin/main', X);
    r.ref('mirror/main', X);
    const report = reconcileRows(
      { rows: [{ code: 'PEWORK-9', state: 'Proposed', evidence: `branch tip ${C}` }] },
      r.git
    );
    expect(report.rows[0].verdict).toBe('possibly-landed');
    expect(report.rows[0].cardCommits.map((c) => c.sha)).toEqual([X, D].sort((a, b) => (a === X ? -1 : 1)));
    expect(report.rows[0].candidates[0].classification).toBe('on-branch-only');
  });

  it('the card code match is exact: PEWORK-1 does not match PEWORK-12 or PEWORK-100', () => {
    const r = world();
    r.commit(D, [M], 'fix (PEWORK-12)');
    r.commit(X, [D], 'fix (PEWORK-100)');
    r.ref('origin/main', X);
    const report = reconcileRows({ rows: [{ code: 'PEWORK-1', state: 'Proposed', evidence: '' }] }, r.git);
    expect(report.rows[0].cardCommits).toEqual([]);
  });

  it('a shallow repository makes every git-based verdict inconclusive and says why, but run ids stay not-a-sha', () => {
    const r = world();
    r.setShallow(true);
    const report = reconcileRows({ rows: rows() }, r.git);
    expect(report.shallow).toBe(true);
    const by = Object.fromEntries(report.rows.map((x) => [x.code, x.verdict]));
    expect(by['PEWORK-7']).toBe('inconclusive');
    expect(by['PEWORK-9']).toBe('inconclusive');
    expect(by['PEWORK-3']).toBe('inconclusive');
    expect(by['PEWORK-12']).toBe('no-candidates');
    expect(report.rows.find((x) => x.code === 'PEWORK-7').reasons).toContain('shallow-repository');
  });

  it('a landed candidate wins over an ambiguous one in the same row, and the ambiguity is still listed', () => {
    const r = world();
    r.commit('a1b2c3d4eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', [A], 'twin');
    const report = reconcileRows(
      { rows: [{ code: 'PEWORK-7', state: 'Proposed', evidence: `${B} and a1b2c3d4e` }] },
      r.git
    );
    expect(report.rows[0].verdict).toBe('landed');
    expect(report.rows[0].candidates.map((c) => c.classification).sort()).toEqual(['ambiguous', 'landed']);
  });

  it('every git command issued is read-only and on the allowlist, and never a fetch, checkout, reset or update', () => {
    const r = world();
    reconcileRows({ rows: rows() }, r.git);
    for (const args of r.log) {
      expect(ALLOWED_GIT_COMMANDS.has(args[0]), args.join(' ')).toBe(true);
      // The search patterns are data (a revert search says "commit"), not git words.
      expect(args.filter((a) => !a.startsWith('--grep=')).join(' ')).not.toMatch(
        /fetch|checkout|reset|update-ref|push|pull|clean|gc|prune|config|add|commit|merge\b(?!-base)/
      );
    }
  });

  it('is deterministic: the same input in a different order gives the same report', () => {
    const a = reconcileRows({ rows: rows() }, world().git);
    const b = reconcileRows({ rows: rows().reverse() }, world().git);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it('rejects a malformed input with a TypeError and reports a row without a code instead of dropping it', () => {
    for (const bad of [null, {}, { rows: 'x' }, { rows: [null] }]) {
      expect(() => reconcileRows(bad, world().git), JSON.stringify(bad)).toThrow(TypeError);
    }
    const report = reconcileRows({ rows: [{ state: 'Proposed', evidence: A }] }, world().git);
    expect(report.rows[0]).toMatchObject({ code: null, verdict: 'invalid-row' });
  });

  it('does not modify its input', () => {
    const input = { rows: rows() };
    const before = JSON.stringify(input);
    reconcileRows(input, world().git);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('the CSV has a header, one line per row and quotes cells that need it', () => {
    const csv = reconcileToCsv(reconcileRows({ rows: rows() }, world().git));
    const lines = csv.trimEnd().split('\n');
    expect(lines[0]).toBe('code,state,verdict,candidates,card_commits,reasons');
    expect(lines).toHaveLength(7);
    expect(lines[2]).toContain('PEWORK-7,Proposed,landed');
  });

  it('the CSV keeps formula-leading card text inert', () => {
    const csv = reconcileToCsv({
      rows: [{ code: '=1+1', state: '@cmd', verdict: 'landed', candidates: [], cardCommits: [], reasons: ['-2'] }],
    });
    expect(csv.split('\n')[1]).toBe("'=1+1,'@cmd,landed,,,'-2");
  });
});

/**
 * PEWORK-293 attribution (review PEMSG-1288, owner PEDEC-31): being an ancestor of origin/main is not the same as being
 * this card's delivery. Each fixture is a way a row can cite a real, landed commit that does not deliver it.
 */
describe('ancestry is not attribution', () => {
  const [P1, P2, P3] = ['a1', 'a2', 'a3'].map((n) => n.repeat(20));
  const verdictOf = (r, code, evidence) =>
    reconcileRows({ rows: [{ code, state: 'Proposed', evidence }] }, r.git).rows[0];
  const on = (r, tip) => {
    r.ref('origin/main', tip);
    r.ref('mirror/main', tip);
  };
  const base = () => {
    const r = fakeRepo();
    r.commit(A, [], 'root');
    return r;
  };

  it('a commit whose subject names the row is landed', () => {
    const r = base();
    r.commit(P1, [A], 'feat: the thing (PEWORK-30)');
    on(r, P1);
    const row = verdictOf(r, 'PEWORK-30', `done in ${P1}`);
    expect(row.verdict).toBe('landed');
    expect(row.candidates[0].attribution).toMatchObject({ kind: 'subject', attributed: true });
  });

  it('valid explicit provenance: a Ticket: trailer names the row even when the subject does not', () => {
    const r = base();
    r.commit(P1, [A], 'serialize the stale-lock break', 'Body text.\n\nTicket: PEWORK-31\nChat: x');
    on(r, P1);
    const row = verdictOf(r, 'PEWORK-31', P1);
    expect(row.verdict).toBe('landed');
    expect(row.candidates[0].attribution).toMatchObject({ kind: 'trailer', attributed: true });
    // the same commit does not deliver a neighbour
    expect(verdictOf(r, 'PEWORK-3', P1).candidates[0].attribution.kind).toBe('other-card');
  });

  it('a Work-Item trailer counts the same way, and several codes on one trailer line each count', () => {
    const r = base();
    r.commit(P1, [A], 'one change for two cards', 'Work-Item: PEWORK-40, PEWORK-41');
    on(r, P1);
    expect(verdictOf(r, 'PEWORK-40', P1).verdict).toBe('landed');
    expect(verdictOf(r, 'PEWORK-41', P1).verdict).toBe('landed');
    expect(verdictOf(r, 'PEWORK-4', P1).verdict).toBe('landed-unattributed');
  });

  it('only a real trailer line is provenance: prose that contains "Ticket: PEWORK-n", or another key, is not', () => {
    const r = base();
    r.commit(P1, [A], 'tidy', 'see the Ticket: PEWORK-50 discussion\nChat: PEWORK-50\nRelated: PEWORK-50');
    on(r, P1);
    const row = verdictOf(r, 'PEWORK-50', P1);
    expect(row.verdict).toBe('landed-unattributed');
    expect(row.candidates[0].attribution.kind).toBe('none');
    expect(row.mentions.map((m) => m.sha)).toEqual([P1]); // the mention is shown, it just attributes nothing
  });

  it('a trailer for PEWORK-5 does not attribute PEWORK-50 or PEWORK-500', () => {
    const r = base();
    r.commit(P1, [A], 'tidy', 'Ticket: PEWORK-5');
    on(r, P1);
    expect(verdictOf(r, 'PEWORK-50', P1).verdict).toBe('landed-unattributed');
    expect(verdictOf(r, 'PEWORK-500', P1).verdict).toBe('landed-unattributed');
    expect(verdictOf(r, 'PEWORK-5', P1).verdict).toBe('landed');
  });

  it('the merge that introduced the commit can carry the row code (landings are merges whose subject names the card)', () => {
    const r = base();
    r.commit(P1, [A], 'work without a tag');
    r.commit(P2, [A, P1], 'Merge task/pework-32-thing-20261214 into main');
    on(r, P2);
    const row = verdictOf(r, 'PEWORK-32', P1);
    expect(row.verdict).toBe('landed');
    expect(row.candidates[0].attribution).toMatchObject({ kind: 'merge-subject', attributed: true });
    expect(verdictOf(r, 'PEWORK-3', P1).verdict).toBe('landed-unattributed');
  });

  it('BASE URL: a sha that appears only inside a blob URL is a base, never a delivery', () => {
    const r = base();
    r.commit(P1, [A], 'feat: something unrelated (PEWORK-33)');
    on(r, P1);
    const row = verdictOf(r, 'PEWORK-34', `Base: https://github.com/o/r/blob/${P1}/src/a.mjs`);
    expect(row.verdict).toBe('landed-unattributed');
    expect(row.candidates[0].attribution).toMatchObject({ kind: 'url-base', attributed: false });
    expect(row.reasons).toContain('unattributed:url-base');
    // even if that base commit happens to name the row, it is still a base, not the delivery: its tag only makes it
    // worth a look
    const own = verdictOf(r, 'PEWORK-33', `https://github.com/o/r/blob/${P1}/x`);
    expect(own.verdict).toBe('possibly-landed');
    expect(own.candidates[0].attribution).toMatchObject({ kind: 'url-base', attributed: false });
  });

  it('a commit link is a citation of the commit, not a base; the same word in prose too is not a base', () => {
    const r = base();
    r.commit(P1, [A], 'feat: delivered (PEWORK-35)');
    on(r, P1);
    expect(verdictOf(r, 'PEWORK-35', `https://github.com/o/r/commit/${P1}`).verdict).toBe('landed');
    expect(verdictOf(r, 'PEWORK-35', `https://github.com/o/r/tree/${P1}/ and merged as ${P1}`).verdict).toBe('landed');
  });

  it('WRONG TICKET: a row that cites another card commit or merge is landed-unattributed, and the other cards are named', () => {
    const r = base();
    r.commit(P1, [A], 'feat: validator (PEWORK-273)');
    r.commit(P2, [A, P1], 'Merge task/pework-273-validator into main');
    on(r, P2);
    const row = verdictOf(r, 'PEWORK-292', `built on the 273 merge ${P2}`);
    expect(row.verdict).toBe('landed-unattributed');
    expect(row.candidates[0].attribution).toMatchObject({
      kind: 'other-card',
      attributed: false,
      codes: ['PEWORK-273'],
    });
    expect(row.reasons).toContain('unattributed:other-card');
  });

  it('NEGATED MENTION: "Not related to PEWORK-n" in the subject does not tie the commit to that card', () => {
    const r = base();
    r.commit(P1, [A], 'chore: tidy (not related to PEWORK-36)');
    r.commit(P2, [P1], 'fix: PEWORK-37 only, does not touch PEWORK-38');
    on(r, P2);
    expect(verdictOf(r, 'PEWORK-36', P1)).toMatchObject({ verdict: 'landed-unattributed' });
    expect(verdictOf(r, 'PEWORK-36', P1).candidates[0].attribution.kind).toBe('negated');
    expect(verdictOf(r, 'PEWORK-37', P2).verdict).toBe('landed');
    expect(verdictOf(r, 'PEWORK-38', P2).candidates[0].attribution.kind).toBe('negated');
  });

  it('REVERTED CHANGE: an attributed commit that a later commit reverts is reverted, not landed', () => {
    const r = base();
    r.commit(P1, [A], 'feat: ledger (PEWORK-39)');
    r.commit(P2, [P1], 'Revert "feat: ledger (PEWORK-39)"', `This reverts commit ${P1}.`);
    on(r, P2);
    const row = verdictOf(r, 'PEWORK-39', P1);
    expect(row.verdict).toBe('reverted');
    expect(row.candidates[0].attribution.revertedBy).toMatchObject({ sha: P2 });
    expect(row.reasons).toContain('attributed-commit-reverted');
  });

  it('a revert of the MERGE that brought a commit in also reverts the commit', () => {
    const r = base();
    r.commit(P1, [A], 'feat: stuff (PEWORK-41)');
    r.commit(P2, [A, P1], 'Merge task/pework-41-stuff into main');
    r.commit(
      P3,
      [P2],
      'Revert "Merge task/pework-41-stuff into main"',
      `This reverts commit ${P2}, reversing changes made to ${A}.`
    );
    on(r, P3);
    expect(verdictOf(r, 'PEWORK-41', P1).verdict).toBe('reverted');
  });

  it('citing the revert commit itself is not a delivery either, even though its subject names the row', () => {
    const r = base();
    r.commit(P1, [A], 'feat: ledger (PEWORK-42)');
    r.commit(P2, [P1], 'Revert "feat: ledger (PEWORK-42)"', `This reverts commit ${P1}.`);
    on(r, P2);
    const row = verdictOf(r, 'PEWORK-42', P2);
    expect(row.candidates[0].attribution).toMatchObject({ kind: 'revert-commit', attributed: false });
    // and the only commit that names the card was reverted, so no delivery survives: not possibly-landed
    expect(row.cardCommits).toMatchObject([{ sha: P1, revertedBy: { sha: P2 } }]);
    expect(row.verdict).toBe('reverted');
    expect(row.reasons).toContain('card-commit-reverted');
  });

  it('a commit that names the card and was reverted, with a second surviving one, keeps the row possibly-landed', () => {
    const r = base();
    r.commit(P1, [A], 'feat: first try (PEWORK-57)');
    r.commit(P2, [P1], 'Revert "feat: first try (PEWORK-57)"', `This reverts commit ${P1}.`);
    r.commit(P3, [P2], 'feat: second try (PEWORK-57)');
    on(r, P3);
    expect(verdictOf(r, 'PEWORK-57', 'lost 8e8e8e8e8e8e')).toMatchObject({ verdict: 'possibly-landed' });
  });

  it('a commit reverted only on another ref (not on the landing ref) is not reverted here', () => {
    const r = base();
    r.commit(P1, [A], 'feat: kept (PEWORK-43)');
    r.commit(P2, [P1], 'Revert "feat: kept (PEWORK-43)"', `This reverts commit ${P1}.`);
    r.ref('origin/main', P1);
    r.ref('mirror/main', P2);
    expect(verdictOf(r, 'PEWORK-43', P1).verdict).toBe('landed');
  });

  it('BODY MENTION: a commit that only mentions the code in its body does not make the row possibly-landed', () => {
    const r = base();
    r.commit(P1, [A], 'squashed work', 'Not related to PEWORK-44.');
    on(r, P1);
    const row = verdictOf(r, 'PEWORK-44', 'lost 8e8e8e8e8e8e');
    expect(row.verdict).toBe('not-landed');
    expect(row.cardCommits).toEqual([]);
    expect(row.mentions).toEqual([{ sha: P1, subject: 'squashed work' }]);
  });

  it('a subject or trailer hit with no cited delivering sha is possibly-landed, and says which it was', () => {
    const r = base();
    r.commit(P1, [A], 'squashed: PEWORK-45 reimplemented');
    r.commit(P2, [P1], 'other squash', 'Ticket: PEWORK-46');
    on(r, P2);
    expect(verdictOf(r, 'PEWORK-45', 'lost 8e8e8e8e8e8e')).toMatchObject({
      verdict: 'possibly-landed',
      cardCommits: [{ sha: P1, via: 'subject' }],
    });
    expect(verdictOf(r, 'PEWORK-46', 'lost 8e8e8e8e8e8e')).toMatchObject({
      verdict: 'possibly-landed',
      cardCommits: [{ sha: P2, via: 'trailer' }],
    });
  });

  it('a revert commit or a negated subject that names the code is not a delivery signal', () => {
    const r = base();
    r.commit(P1, [A], 'Revert "feat (PEWORK-47)"', `This reverts commit ${'e'.repeat(40)}.`);
    r.commit(P2, [P1], 'chore: unrelated to PEWORK-48');
    on(r, P2);
    expect(verdictOf(r, 'PEWORK-47', 'lost 8e8e8e8e8e8e').verdict).toBe('not-landed');
    expect(verdictOf(r, 'PEWORK-48', 'lost 8e8e8e8e8e8e').verdict).toBe('not-landed');
  });

  it('the two signals are never merged: an unattributed cited commit and a subject hit are reported side by side', () => {
    const r = base();
    r.commit(P1, [A], 'base work');
    r.commit(P2, [P1], 'feat: PEWORK-49 delivered as a squash');
    on(r, P2);
    const row = verdictOf(r, 'PEWORK-49', P1);
    expect(row.verdict).toBe('possibly-landed');
    expect(row.candidates[0]).toMatchObject({ classification: 'landed', attribution: { kind: 'none' } });
    expect(row.cardCommits[0].sha).toBe(P2);
  });

  it('attributed ancestry beats an unattributed one in the same row', () => {
    const r = base();
    r.commit(P1, [A], 'base work');
    r.commit(P2, [P1], 'feat: delivered (PEWORK-51)');
    on(r, P2);
    expect(verdictOf(r, 'PEWORK-51', `base ${P1} then ${P2}`).verdict).toBe('landed');
  });

  it('an attributed commit that is only on the mirror is mirror-only; an unattributed one is landed-unattributed', () => {
    const r = base();
    r.commit(P1, [A], 'feat: mirror only (PEWORK-52)');
    r.commit(P2, [A], 'plain mirror only');
    r.commit(P3, [P1, P2], 'Merge mirror');
    r.ref('origin/main', A);
    r.ref('mirror/main', P3);
    expect(verdictOf(r, 'PEWORK-52', P1).verdict).toBe('mirror-only');
    expect(verdictOf(r, 'PEWORK-53', P2).verdict).toBe('landed-unattributed');
  });

  it('says why: a mirror-only verdict carries the mirror-only reason, and an unattributed one does not', () => {
    const r = base();
    r.commit(P1, [A], 'feat: mirror only (PEWORK-52)');
    r.ref('origin/main', A);
    r.ref('mirror/main', P1);
    expect(verdictOf(r, 'PEWORK-52', P1).reasons).toEqual(['mirror-only']);
    expect(verdictOf(r, 'PEWORK-53', P1).reasons).toEqual(['unattributed:other-card']);
  });

  it('a row whose only evidence is an ambiguous abbreviation is inconclusive, never not-landed, and says why', () => {
    const r = base();
    r.commit('a1b2c3d4eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', [A], 'twin one');
    r.commit('a1b2c3d4ffffffffffffffffffffffffffffffff', [A], 'twin two');
    on(r, A);
    const row = verdictOf(r, 'PEWORK-57', 'done in a1b2c3d4e');
    expect(row.candidates.map((c) => c.classification)).toEqual(['ambiguous']);
    expect(row.verdict).toBe('inconclusive');
    expect(row.reasons).toEqual(['ambiguous-candidate']);
  });

  it('an ambiguous word beside a subject hit still names the ambiguity while the row stays possibly-landed', () => {
    const r = base();
    r.commit('a1b2c3d4eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', [A], 'twin one');
    r.commit('a1b2c3d4ffffffffffffffffffffffffffffffff', [A], 'twin two');
    r.commit(P1, [A], 'feat: rebased delivery (PEWORK-58)');
    on(r, P1);
    const row = verdictOf(r, 'PEWORK-58', 'was a1b2c3d4e');
    expect(row.verdict).toBe('possibly-landed');
    expect(row.reasons).toEqual(['ambiguous-candidate']);
  });

  it('a 32-hex Notion id that no object has is not-a-sha, so a row that cites only ids and run ids is no-candidates', () => {
    const r = base();
    on(r, A);
    const row = verdictOf(r, 'PEWORK-67', 'notion 2f4a9c1e8b7d4a3f9c0e5b6a7d8e9f01 and CI run 48986694693');
    expect(row.verdict).toBe('no-candidates');
    expect(row.candidates.map((c) => [c.classification, c.detail])).toEqual([
      ['not-a-sha', 'notion-id-shaped'],
      ['not-a-sha', 'ci-run-id'],
    ]);
  });

  it('records the tip of every ref it read, null for a ref that is missing', () => {
    const r = base();
    r.ref('origin/main', A);
    const report = reconcileRows({ rows: [] }, r.git, { refs: ['origin/main', 'mirror/main'] });
    expect(report.refTips).toEqual({ 'origin/main': A, 'mirror/main': null });
  });

  it('does not search commit messages at all in a shallow clone (an absent hit proves nothing there)', () => {
    const r = base();
    r.commit(P1, [A], 'feat: x (PEWORK-54)');
    on(r, P1);
    r.setShallow(true);
    const row = verdictOf(r, 'PEWORK-54', 'no sha here');
    expect(row.verdict).toBe('no-candidates');
    expect(r.log.filter((args) => args.some((a) => a.startsWith('--grep=')))).toEqual([]);
  });

  it('says so when the message search hit its limit, so a delivery older than the limit is not silently missed', () => {
    const r = base();
    let parent = A;
    for (let n = 0; n < 55; n++) {
      const id = `${n.toString(16).padStart(2, '0')}`.repeat(20);
      r.commit(id, [parent], `chore ${n}`, 'Related to PEWORK-55');
      parent = id;
    }
    on(r, parent);
    const row = verdictOf(r, 'PEWORK-55', 'no sha');
    expect(row.reasons).toContain('card-search-truncated');
    expect(row.mentions.length).toBeLessThanOrEqual(5);
  });

  it('the CSV shows how each cited commit is attributed', () => {
    const r = base();
    r.commit(P1, [A], 'base work');
    on(r, P1);
    const report = reconcileRows({ rows: [{ code: 'PEWORK-56', state: 'Proposed', evidence: P1 }] }, r.git);
    expect(reconcileToCsv(report)).toContain(`${P1}:landed[none]`);
  });
});

describe('attribution helpers', () => {
  it('namesCodePositively matches the whole code, case-insensitively, inside branch names, and not neighbours', () => {
    expect(namesCodePositively('Merge task/pework-7-thing into main', 'PEWORK-7')).toBe(true);
    expect(namesCodePositively('feat(x): thing (PEWORK-7)', 'PEWORK-7')).toBe(true);
    expect(namesCodePositively('PEWORK-70: thing', 'PEWORK-7')).toBe(false);
    expect(namesCodePositively('xPEWORK-7 thing', 'PEWORK-7')).toBe(false);
    expect(namesCodePositively('PEWORK-1.2 and PEWORK-1x2', 'PEWORK-1.2')).toBe(true);
    expect(namesCodePositively('PEWORK-1x2', 'PEWORK-1.2')).toBe(false);
  });

  // Both subjects are on main; read as negated, their tickets looked undone.
  it('a negation of something else in the subject does not negate the ticket tag after it', () => {
    const ciBrief = 'feat(ci-brief): compare failure causes, not test names alone (PEWORK-1215, PEWORK-1218)';
    const smudge = 'fix(smudge): a held partial stroke is not published by an unrelated flush (PEWORK-1375)';
    expect(namesCodePositively(ciBrief, 'PEWORK-1215')).toBe(true);
    expect(namesCodePositively(ciBrief, 'PEWORK-1218')).toBe(true);
    expect(namesCodePositively(smudge, 'PEWORK-1375')).toBe(true);
    expect(namesCodePositively('feat: nothing unrelated here (PEWORK-5)', 'PEWORK-5')).toBe(true);
    expect(namesCodePositively('not only PEWORK-5', 'PEWORK-5')).toBe(true);
    // A negation that ends its own sentence does not reach into the tag behind it.
    expect(namesCodePositively('fix: close the lock when it should not (PEWORK-5)', 'PEWORK-5')).toBe(true);
    expect(namesCodePositively('fix: skip files that do not change (PEWORK-5)', 'PEWORK-5')).toBe(true);
    expect(namesCodePositively('fix: clicking outside no longer closes (PEWORK-5)', 'PEWORK-5')).toBe(true);
  });

  it('a negation that is about the ticket still applies, through its own words and a list of codes', () => {
    for (const subject of [
      'unrelated to PEWORK-5',
      "this isn't part of PEWORK-5",
      'not a fix for PEWORK-5',
      'other than PEWORK-5',
      'does not touch PEWORK-4, PEWORK-5',
      'covers everything except PEWORK-4 and PEWORK-5',
      'does not fully fix PEWORK-5',
      'no longer closes PEWORK-5',
      'no fix yet (PEWORK-5)',
      'not a full fix for PEWORK-5',
      'not closing out PEWORK-5',
      'does not solve PEWORK-5',
      'does not finish (PEWORK-5)',
      'not fixed: PEWORK-5',
      'partial, not done yet (PEWORK-4, PEWORK-5)',
    ]) {
      expect(namesCodePositively(subject, 'PEWORK-5'), subject).toBe(false);
    }
  });

  it('tells a merge of main into a branch from a merge of work into main', () => {
    for (const subject of [
      'Merge main into task/pework-5-thing',
      "Merge remote-tracking branch 'origin/main' into task/x",
      'merge: main into the task branch before landing',
      'merge: sync latest origin main',
      'Merge origin/main',
      'Sync main for export cancellation fix',
      'Sync PEWORK-5 with published main',
    ]) {
      expect(SYNC_MERGE.test(subject), subject).toBe(true);
    }
    for (const subject of [
      'Merge task/pework-5-thing into main',
      'Merge the main menu fix into main (PEWORK-5)',
      'Merge main-menu into main',
      'Merge the thing into main',
    ]) {
      expect(SYNC_MERGE.test(subject), subject).toBe(false);
    }
  });

  it('negation applies within the same clause, and a positive mention elsewhere still counts', () => {
    expect(namesCodePositively('Not related to PEWORK-5', 'PEWORK-5')).toBe(false);
    expect(namesCodePositively("doesn't change PEWORK-5", 'PEWORK-5')).toBe(false);
    expect(namesCodePositively('without PEWORK-5', 'PEWORK-5')).toBe(false);
    expect(namesCodePositively('PEWORK-5: do not touch PEWORK-6', 'PEWORK-5')).toBe(true);
    expect(namesCodePositively('PEWORK-5: do not touch PEWORK-6', 'PEWORK-6')).toBe(false);
    expect(namesCodePositively('not PEWORK-5; PEWORK-5 itself', 'PEWORK-5')).toBe(true);
    expect(namesCodePositively('nothing like it happened. PEWORK-5 done', 'PEWORK-5')).toBe(true);
    expect(namesCodePositively('', 'PEWORK-5')).toBe(false);
    expect(namesCodePositively(undefined, 'PEWORK-5')).toBe(false);
  });

  it('trailerCodes reads only Ticket: and Work-Item: lines, one or many codes, upper-cased and sorted', () => {
    expect(trailerCodes('x\n\nTicket: pework-9\nChat: PEWORK-3\nWork-Item: PEWORK-2, PEDEC-31\n')).toEqual([
      'PEDEC-31',
      'PEWORK-2',
      'PEWORK-9',
    ]);
    expect(trailerCodes('prose Ticket: PEWORK-1 inline')).toEqual([]);
    expect(trailerCodes(undefined)).toEqual([]);
  });

  it('rejects a whole malformed trailer value while preserving explicit code lists', () => {
    for (const value of [
      'PEWORK-410, unrelated to PEWORK-41',
      'not PEWORK-41',
      'PEWORK-41x',
      'PEWORK-41_',
      'PEWORK-41.2',
    ]) {
      expect(trailerCodes(`Ticket: ${value}`)).toEqual([]);
    }
    expect(trailerCodes('Ticket: pework-41, PEWORK-410, pework-41\nWork-Item: PEDEC-7, PEMSG-2')).toEqual([
      'PEDEC-7',
      'PEMSG-2',
      'PEWORK-41',
      'PEWORK-410',
    ]);
  });

  it('urlBaseWords: only words that appear nowhere outside a non-commit URL', () => {
    const only = 'a'.repeat(12);
    const both = 'b'.repeat(12);
    const link = 'c'.repeat(12);
    const text = `https://x.test/o/r/blob/${only}/f and https://x.test/o/r/tree/${both}/ then ${both} and https://x.test/o/r/commit/${link}`;
    expect([...urlBaseWords(text)]).toEqual([only]);
    expect([...urlBaseWords(`https://x.test/o/r/compare/${only}...${both}`)].sort()).toEqual([only, both].sort());
    expect([...urlBaseWords(undefined)]).toEqual([]);
  });

  it('attributionOf reads a code that continues into a word character as another token, not as this card', () => {
    // `PEWORK-41_`, `PEWORK-41x` and `PEWORK-410` are not `PEWORK-41`; a subject that only has them is not about this card at all.
    for (const subject of ['fix: PEWORK-41_ thing', 'fix: PEWORK-41x thing', 'fix: PEWORK-410 thing']) {
      expect(attributionOf('PEWORK-41', { commit: 'c'.repeat(40), subject })).toMatchObject({
        kind: expect.stringMatching(/^(?:none|other-card)$/),
        attributed: false,
      });
    }
    expect(attributionOf('PEWORK-41', { commit: 'c'.repeat(40), subject: 'fix: PEWORK-41 thing' })).toMatchObject({
      kind: 'subject',
      attributed: true,
    });
    // A negated subject still reads as negated: it does name the card.
    expect(
      attributionOf('PEWORK-41', { commit: 'c'.repeat(40), subject: 'chore: unrelated to PEWORK-41' })
    ).toMatchObject({
      kind: 'negated',
      attributed: false,
    });
  });

  it('attributionOf has no attribution for a word that is not a commit', () => {
    expect(attributionOf('PEWORK-1', { token: 'abcdef123', classification: 'not-found' })).toMatchObject({
      kind: 'none',
      attributed: false,
    });
  });
});

describe('the command line', () => {
  const capture = (files = {}, gitImpl = world().git) => {
    const out = [];
    const err = [];
    return {
      io: {
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
        readText: (p) => {
          if (!(p in files)) throw new Error(`ENOENT: ${p}`);
          return files[p];
        },
        git: gitImpl,
      },
      out,
      err,
    };
  };
  const snapshot = JSON.stringify({ rows: [{ code: 'PEWORK-7', state: 'Proposed', evidence: B }] });

  it('prints the JSON report or the CSV, and returns 0', () => {
    const a = capture({ 's.json': snapshot });
    expect(run(['s.json'], a.io)).toBe(0);
    expect(JSON.parse(a.out.join('')).rows[0].verdict).toBe('landed');
    const b = capture({ 's.json': snapshot });
    expect(run(['s.json', '--csv'], b.io)).toBe(0);
    expect(b.out.join('')).toContain('PEWORK-7,Proposed,landed');
  });

  it('exits 3 with the report still printed when the repository is shallow or a row is inconclusive, 0 otherwise', () => {
    const shallow = world();
    shallow.setShallow(true);
    const a = capture({ 's.json': snapshot }, shallow.git);
    expect(run(['s.json'], a.io)).toBe(INCOMPLETE_EXIT_CODE);
    expect(INCOMPLETE_EXIT_CODE).toBe(3);
    expect(JSON.parse(a.out.join('')).shallow).toBe(true);
    // a shallow clone is incomplete even when no row happens to be inconclusive (nothing to resolve, and no search was possible)
    const quiet = capture(
      { 'q.json': JSON.stringify({ rows: [{ code: 'PEWORK-7', state: 'Proposed', evidence: 'CI run 48986694693' }] }) },
      shallow.git
    );
    expect(run(['q.json'], quiet.io)).toBe(3);
    expect(JSON.parse(quiet.out.join('')).counts.inconclusive).toBe(0);
    const broken = world();
    broken.failWhen((args) => args[0] === 'merge-base');
    const b = capture({ 's.json': snapshot }, broken.git);
    expect(run(['s.json'], b.io)).toBe(3);
    expect(JSON.parse(b.out.join('')).rows[0].verdict).toBe('inconclusive');
    const csv = capture({ 's.json': snapshot }, broken.git);
    expect(run(['s.json', '--csv'], csv.io)).toBe(3);
    expect(run(['s.json'], capture({ 's.json': snapshot }).io)).toBe(0);
  });

  it('returns 2 with nothing on stdout for no arguments, an unknown option, a missing file, bad JSON or a malformed snapshot', () => {
    for (const [argv, files] of [
      [[], {}],
      [['s.json', '--bogus'], { 's.json': snapshot }],
      [['missing.json'], {}],
      [['s.json'], { 's.json': '{nope' }],
      [['s.json'], { 's.json': '{"rows":"x"}' }],
    ]) {
      const c = capture(files);
      expect(run(argv, c.io), JSON.stringify(argv)).toBe(2);
      expect(c.out).toEqual([]);
    }
  });

  it('--help prints usage to stderr and returns 0', () => {
    const c = capture();
    expect(run(['--help'], c.io)).toBe(0);
    expect(c.err.join('')).toContain('Usage');
  });
});

describe('hardening found by review', () => {
  it('a failing `log -1` for the subject makes the candidate inconclusive instead of landed with a null subject', () => {
    const r = world();
    r.failWhen((args) => args[0] === 'log' && args.includes('-1'));
    expect(classifyCandidate(B, r.git, REFS)).toMatchObject({ classification: 'inconclusive' });
  });

  it('when one of several same-prefix objects fails cat-file the answer is inconclusive, not a skip to the next object', () => {
    const r = world();
    r.other(`${B.slice(0, 12)}0000`, 'blob');
    let n = 0;
    const git = (args) => (args[0] === 'cat-file' && n++ === 0 ? { status: 128, stdout: '' } : r.git(args));
    expect(classifyCandidate(B.slice(0, 12), git, REFS)).toMatchObject({ classification: 'inconclusive' });
  });

  it('a word that is not 9-40 hex characters never reaches git, even if it looks like an option', () => {
    const r = world();
    for (const bad of ['--output=/tmp/x', '-1234567890', 'abc', 'g'.repeat(12), `${A}0`]) {
      expect(classifyCandidate(bad, r.git, REFS), bad).toMatchObject({
        classification: 'not-a-sha',
        detail: 'invalid-token',
      });
    }
    expect(r.log).toEqual([]);
  });

  it('refs and grepRef must be non-empty names that do not start with "-"', () => {
    const rows = { rows: [{ code: 'PEWORK-7', state: 'Proposed', evidence: B }] };
    for (const refs of [[], ['--all'], ['origin/main', ''], [7], 'origin/main']) {
      expect(() => reconcileRows(rows, world().git, { refs }), JSON.stringify(refs)).toThrow(TypeError);
    }
    expect(() => reconcileRows(rows, world().git, { grepRef: '-n' })).toThrow(TypeError);
    expect(() => reconcileRows(rows, world().git, { refs: [], grepRef: 'origin/main' })).toThrow(TypeError);
    expect(() => reconcileRows(rows, world().git, { refs: ['origin/main', '--all'], grepRef: 'origin/main' })).toThrow(
      TypeError
    );
    expect(() => reconcileRows(rows, world().git, { refs: ['origin/main'], grepRef: 'origin/main' })).not.toThrow();
  });

  it('a card code is matched literally: regex metacharacters in it do not match other text', () => {
    const r = world();
    r.commit(D, [M], 'fix (PEWORK-1x2)');
    r.commit(X, [D], 'fix (PEWORK-1.2)');
    r.ref('origin/main', X);
    const report = reconcileRows({ rows: [{ code: 'PEWORK-1.2', state: 'Proposed', evidence: '' }] }, r.git);
    expect(report.rows[0].cardCommits.map((c) => c.sha)).toEqual([X]);
  });

  it('the same word in several rows costs one resolution, not one per row', () => {
    const r = world();
    const rows = [1, 2, 3].map((n) => ({ code: `PEWORK-${n}`, state: 'Proposed', evidence: B }));
    reconcileRows({ rows }, r.git);
    expect(r.log.filter((a) => a[0] === 'rev-parse' && a[1].startsWith('--disambiguate=')).length).toBe(1);
  });
});

describe('the git allowlist', () => {
  it('refuses any command outside the allowlist before the runner sees it, in the library and in the real runner', () => {
    const seen = [];
    const spy = (args) => (seen.push(args), { status: 0, stdout: '' });
    for (const cmd of ['fetch', 'checkout', 'reset', 'update-ref', 'push', 'config', 'gc', 'merge']) {
      expect(() => call(spy, [cmd, 'x']), cmd).toThrow(/not allowed/);
      expect(() => realGit([cmd, 'x']), cmd).toThrow(/not allowed/);
    }
    expect(seen).toEqual([]);
    expect(call(spy, ['log', '-1'])).toEqual({ status: 0, stdout: '' });
  });
});

describe('the shallow probe fails closed', () => {
  const rowsIn = { rows: [{ code: 'PEWORK-7', state: 'Proposed', evidence: B }] };
  it('treats a failing probe, an unexpected answer and a throwing runner as shallow', () => {
    for (const probe of [
      () => ({ status: 128, stdout: '' }),
      () => ({ status: 0, stdout: 'maybe\n' }),
      () => ({ status: 0, stdout: '' }),
      () => {
        throw new Error('spawn failed');
      },
    ]) {
      const r = world();
      const git = (args) => (args[1] === '--is-shallow-repository' ? probe() : r.git(args));
      const report = reconcileRows(rowsIn, git);
      expect(report.shallow).toBe(true);
      expect(report.rows[0].verdict).toBe('inconclusive');
    }
  });
});

/**
 * Everything above talks to an in-memory model of git, and a model only knows what its author believed about git. The
 * review of PEWORK-293 found two commands whose real output disagreed with the model (a first-parent ancestry-path log
 * and a message search), so these tests run the same library against a throwaway repository and real git processes.
 */
describe('against a real git repository (review of PEWORK-293)', () => {
  const directories = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  /** A throwaway repository on branch `main`; every call is a real git process with a fixed identity and no signing. */
  function scratchRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'reconcile-real-'));
    directories.push(dir);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const config = [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.autocrlf=false',
    ];
    const sh = (...args) => {
      const result = spawnSync('git', [...config, ...args], { cwd: dir, encoding: 'utf8', env });
      if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
      return result.stdout.trim();
    };
    // The runner the library sees: the same shape as `realGit`, but pointed at the scratch repository.
    const git = (args) => {
      const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env });
      return { status: result.status ?? 128, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    };
    sh('init', '-q', '-b', 'main');
    let files = 0;
    const commit = (subject, body = '') => {
      files += 1;
      writeFileSync(join(dir, `file-${files}.txt`), `${files}\n`);
      sh('add', '-A');
      sh('commit', '-q', '-m', body ? `${subject}\n\n${body}` : subject);
      return sh('rev-parse', 'HEAD');
    };
    const head = () => sh('rev-parse', 'HEAD');
    return { dir, sh, git, commit, head };
  }

  const REF = ['main'];
  const classify = (r, sha) => classifyCandidate(sha, r.git, REF);
  const rowOf = (r, code, evidence = 'no commit word here') =>
    reconcileRows({ rows: [{ code, state: 'Proposed', evidence }] }, r.git, { refs: REF }).rows[0];

  it('credits EVERY commit of a merged branch to the merge into main, and a commit already on the main line to nothing', () => {
    const r = scratchRepo();
    const root = r.commit('root');
    r.sh('checkout', '-q', '-b', 'feat');
    const branch = [r.commit('feat one (PEWORK-7)'), r.commit('feat two'), r.commit('feat three')];
    r.sh('checkout', '-q', 'main');
    const moved = r.commit('main moves');
    r.sh('merge', '-q', '--no-ff', '-m', 'Merge task/pework-7 into main', 'feat');
    const merge = r.head();
    // `git log --first-parent --ancestry-path` returns nothing for the first and second of these: only the tip is found.
    for (const sha of branch) {
      expect(classify(r, sha), sha).toMatchObject({
        classification: 'landed',
        introducedBy: { sha: merge, subject: 'Merge task/pework-7 into main' },
      });
    }
    // On the first-parent line already: landed as itself, not credited to the merge that follows it.
    for (const sha of [root, moved, merge]) {
      expect(classify(r, sha), sha).toMatchObject({ classification: 'landed', introducedBy: null });
    }
  });

  it('credits a commit to the merge INTO main when its branch had merged main in first (a sync merge)', () => {
    const r = scratchRepo();
    r.commit('root');
    r.sh('checkout', '-q', '-b', 'side');
    const work = r.commit('feature work (PEWORK-30)');
    r.sh('checkout', '-q', 'main');
    r.commit('main moves again');
    r.sh('checkout', '-q', 'side');
    r.sh('merge', '-q', '--no-ff', '-m', 'Merge main into the feature branch', 'main');
    const sync = r.head();
    r.sh('checkout', '-q', 'main');
    r.sh('merge', '-q', '--no-ff', '-m', 'Merge task/pework-30-feature into main', 'side');
    const merge = r.head();
    expect(classify(r, work)).toMatchObject({ classification: 'landed', introducedBy: { sha: merge } });
    expect(classify(r, sync)).toMatchObject({ classification: 'landed', introducedBy: { sha: merge } });
  });

  it('finds the right merge among several later ones, over a long first-parent line', () => {
    const r = scratchRepo();
    r.commit('root');
    const merged = [];
    for (const name of ['first', 'second', 'third']) {
      r.sh('checkout', '-q', '-b', name);
      const commits = [r.commit(`${name} one`), r.commit(`${name} two`)];
      r.sh('checkout', '-q', 'main');
      for (let n = 0; n < 5; n++) r.commit(`filler after ${name} ${n}`);
      r.sh('merge', '-q', '--no-ff', '-m', `Merge ${name} into main`, name);
      merged.push({ name, commits, merge: r.head() });
      for (let n = 0; n < 4; n++) r.commit(`filler after merging ${name} ${n}`);
    }
    for (const { name, commits, merge } of merged) {
      for (const sha of commits) {
        expect(classify(r, sha), `${name} ${sha}`).toMatchObject({
          introducedBy: { sha: merge, subject: `Merge ${name} into main` },
        });
      }
    }
  });

  it('a cited commit that is only on a side branch is on-branch-only and has no merge', () => {
    const r = scratchRepo();
    r.commit('root');
    r.sh('checkout', '-q', '-b', 'wip');
    const wip = r.commit('wip (PEWORK-9)');
    r.sh('checkout', '-q', 'main');
    r.commit('main moves');
    expect(classify(r, wip)).toMatchObject({ classification: 'on-branch-only', landedOn: [] });
    expect(classify(r, wip).introducedBy).toBeNull();
  });

  describe('the card-code message search', () => {
    it('a body that only mentions the code never makes the row possibly-landed; a subject hit does', () => {
      const r = scratchRepo();
      r.commit('feat: x', 'Follow-up of PEWORK-9, which is unrelated to this change.');
      const mentioned = rowOf(r, 'PEWORK-9');
      expect(mentioned.verdict).toBe('no-candidates');
      expect(mentioned.cardCommits).toEqual([]);
      expect(mentioned.mentions.map((m) => m.subject)).toEqual(['feat: x']);
      r.commit('fix: the thing (PEWORK-9)');
      const delivered = rowOf(r, 'PEWORK-9');
      expect(delivered.verdict).toBe('possibly-landed');
      expect(delivered.cardCommits.map((c) => [c.subject, c.via])).toEqual([['fix: the thing (PEWORK-9)', 'subject']]);
    });

    it('matches the code case-insensitively, at the end of the subject, and not as the prefix of another code', () => {
      const r = scratchRepo();
      r.commit('work on pework-12 is done');
      r.commit('finish PEWORK-13');
      r.commit('feat: other (PEWORK-140)');
      r.commit('feat: another (PEWORK-1400) and (PEWORK-14000)');
      expect(rowOf(r, 'PEWORK-12').cardCommits.map((c) => c.subject)).toEqual(['work on pework-12 is done']);
      expect(rowOf(r, 'PEWORK-13').cardCommits.map((c) => c.subject)).toEqual(['finish PEWORK-13']);
      expect(rowOf(r, 'PEWORK-14').cardCommits).toEqual([]);
      expect(rowOf(r, 'PEWORK-14').verdict).toBe('no-candidates');
      expect(rowOf(r, 'PEWORK-140').cardCommits.map((c) => c.subject)).toEqual(['feat: other (PEWORK-140)']);
    });

    it('does not attribute malformed trailers, body lookalikes or malformed subject codes', () => {
      const r = scratchRepo();
      r.commit('root');
      const malformed = r.commit('fix: change', 'Ticket: PEWORK-410, unrelated to PEWORK-41');
      const prose = r.commit('fix: another', 'Ticket: PEWORK-41\n\nThis paragraph follows the example.');
      const suffix = r.commit('fix: PEWORK-41x and PEWORK-41_');
      for (const sha of [malformed, prose, suffix]) {
        const row = rowOf(r, 'PEWORK-41', `done in ${sha}`);
        expect(row.verdict).toBe('landed-unattributed');
        expect(row.candidates[0].attribution.attributed).toBe(false);
      }
      expect(rowOf(r, 'PEWORK-41').cardCommits).toEqual([]);
    });

    it('lists the newest five commits and says when there were more', () => {
      const r = scratchRepo();
      for (let n = 1; n <= 5; n++) r.commit(`chore: step ${n} (PEWORK-15)`);
      const five = rowOf(r, 'PEWORK-15');
      expect(five.cardCommits).toHaveLength(5);
      expect(five.reasons).toEqual([]);
      r.commit('chore: step 6 (PEWORK-15)');
      r.commit('chore: step 7 (PEWORK-15)');
      const seven = rowOf(r, 'PEWORK-15');
      expect(seven.cardCommits.map((c) => c.subject)).toEqual([
        'chore: step 7 (PEWORK-15)',
        'chore: step 6 (PEWORK-15)',
        'chore: step 5 (PEWORK-15)',
        'chore: step 4 (PEWORK-15)',
        'chore: step 3 (PEWORK-15)',
      ]);
      expect(seven.reasons).toEqual(['card-hits-capped']);
    });

    it('says so when there are more than five body mentions, too', () => {
      const r = scratchRepo();
      for (let n = 1; n <= 6; n++) r.commit(`chore: step ${n}`, 'Related to PEWORK-16');
      const row = rowOf(r, 'PEWORK-16');
      expect(row.mentions).toHaveLength(5);
      expect(row.reasons).toEqual(['card-hits-capped']);
      expect(row.verdict).toBe('no-candidates');
    });

    it('a reverted delivery is reverted: git writes the "This reverts commit" line the search relies on', () => {
      const r = scratchRepo();
      r.commit('root');
      r.commit('feat: the thing (PEWORK-17)');
      r.sh('revert', '--no-edit', 'HEAD');
      const row = rowOf(r, 'PEWORK-17');
      expect(row.verdict).toBe('reverted');
      expect(row.reasons).toEqual(['card-commit-reverted']);
      const cited = r.sh('rev-parse', 'HEAD~1');
      const viaCitation = rowOf(r, 'PEWORK-17', `done in ${cited}`);
      expect(viaCitation.verdict).toBe('reverted');
      expect(viaCitation.candidates[0].attribution).toMatchObject({ kind: 'subject', attributed: true });
      expect(viaCitation.candidates[0].attribution.revertedBy.subject).toBe('Revert "feat: the thing (PEWORK-17)"');
    });
  });

  describe('what a cited commit proves, with real commit messages', () => {
    it('a base the row branched from is landed-unattributed, a commit that names it is landed, a trailer counts too', () => {
      const r = scratchRepo();
      const root = r.commit('root');
      const delivery = r.commit('feat: the thing (PEWORK-20)');
      const trailer = r.commit('serialize the stale-lock break', 'Body text.\n\nTicket: PEWORK-21\nChat: x');
      const other = r.commit('feat: another card (PEWORK-22)');
      // A row with no commit of its own (no subject names PEWORK-24), only a base it started from.
      const base = rowOf(r, 'PEWORK-24', `Branched from ${root}, nothing implemented yet`);
      expect(base.verdict).toBe('landed-unattributed');
      expect(base.reasons).toEqual(['unattributed:none']);
      expect(rowOf(r, 'PEWORK-20', `done in ${delivery}`).verdict).toBe('landed');
      expect(rowOf(r, 'PEWORK-21', `done in ${trailer}`).candidates[0].attribution.kind).toBe('trailer');
      expect(rowOf(r, 'PEWORK-21', `done in ${trailer}`).verdict).toBe('landed');
      const wrongCard = rowOf(r, 'PEWORK-25', `see ${other}`);
      expect(wrongCard.verdict).toBe('landed-unattributed');
      expect(wrongCard.candidates[0].attribution).toMatchObject({ kind: 'other-card', codes: ['PEWORK-22'] });
    });

    it('a commit that landed through a merge named after the card is attributed by the merge subject', () => {
      const r = scratchRepo();
      r.commit('root');
      r.sh('checkout', '-q', '-b', 'task');
      const work = r.commit('serialize the stale-lock break');
      r.sh('checkout', '-q', 'main');
      r.commit('main moves');
      r.sh('merge', '-q', '--no-ff', '-m', 'Merge task/pework-23-locks (PEWORK-23) into main', 'task');
      const row = rowOf(r, 'PEWORK-23', `done in ${work}`);
      expect(row.verdict).toBe('landed');
      expect(row.candidates[0].attribution).toMatchObject({ kind: 'merge-subject', attributed: true });
    });
  });
});

describe('read-only guarantee', () => {
  it('the library and the CLI contain no write, network or non-allowlisted git word', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['scripts/lib/reconcile-report.mjs', 'scripts/king-reconcile-report.mjs']) {
      const source = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(source, file).not.toMatch(
        /supabase|node:http|node:https|fetch\(|writeFile|appendFile|unlink|rmSync|mkdirSync/
      );
    }
  });
});
