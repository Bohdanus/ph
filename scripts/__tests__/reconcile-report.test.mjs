import { describe, expect, it } from 'vitest';

import {
  ALLOWED_GIT_COMMANDS,
  call,
  classifyCandidate,
  extractCandidates,
  reconcileRows,
  reconcileToCsv,
} from '../lib/reconcile-report.mjs';
import { realGit, run } from '../king-reconcile-report.mjs';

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
    if (cmd === 'rev-parse' && rest[0] === '--verify')
      return refs[rest[2]] ? { status: 0, stdout: `${refs[rest[2]]}\n` } : { status: 1, stdout: '' };
    if (cmd === 'cat-file' && rest[0] === '-t') {
      const t = commits.has(rest[1]) ? 'commit' : others.get(rest[1]);
      return t ? { status: 0, stdout: `${t}\n` } : { status: 128, stdout: '' };
    }
    if (cmd === 'merge-base' && rest[0] === '--is-ancestor') {
      const [a, ref] = [rest[1], rest[2]];
      if (!refs[ref] || !commits.has(a)) return { status: 128, stdout: '' };
      return { status: ancestors(refs[ref]).has(a) ? 0 : 1, stdout: '' };
    }
    if (cmd === 'log' && rest.includes('--first-parent')) {
      const [sha, ref] = rest[rest.length - 1].split('..');
      const chain = [];
      for (let c = refs[ref]; c; c = commits.get(c).parents[0]) chain.push(c);
      const onPath = chain.filter((c) => c !== sha && ancestors(c).has(sha)).reverse(); // oldest first
      return {
        status: 0,
        stdout: onPath.map((c) => `${c}\t${commits.get(c).parents.join(' ')}\t${commits.get(c).subject}\n`).join(''),
      };
    }
    if (cmd === 'log' && rest.includes('-1')) {
      const sha = rest[rest.length - 1];
      return commits.has(sha) ? { status: 0, stdout: `${commits.get(sha).subject}\n` } : { status: 128, stdout: '' };
    }
    if (cmd === 'log' && rest.some((r) => r.startsWith('--grep='))) {
      const ref = rest[0];
      const re = new RegExp(rest.find((r) => r.startsWith('--grep=')).slice(7), 'i');
      const hits = [...ancestors(refs[ref])]
        .filter((c) => re.test(commits.get(c).subject))
        .sort((x, y) => commits.get(y).index - commits.get(x).index);
      return { status: 0, stdout: hits.map((c) => `${c}\t${commits.get(c).subject}\n`).join('') };
    }
    return { status: 129, stdout: '', stderr: `fake git: unsupported ${args.join(' ')}` };
  };
  return {
    git,
    log,
    commit(sha, parents, subject) {
      commits.set(sha, { parents, subject, index: commits.size });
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
      ['PEWORK-13', 'landed'],
      ['PEWORK-14', 'no-candidates'],
    ]);
    expect(report.counts).toMatchObject({ rows: 6, landed: 2, 'not-landed': 2, 'no-candidates': 2 });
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
      expect(args.join(' ')).not.toMatch(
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
