/**
 * PEWORK-293: which board rows that still say Proposed already have their work in git?
 *
 * The dispatch validator (PEWORK-273) can only notice that a row's evidence contains a commit-like word; it never
 * touches git. This module resolves those words against a repository, read-only, and says for each row what git
 * can and cannot support. It changes no card and no ref. The report is evidence for a human: it never decides that
 * a card is done.
 *
 * GIT IS INJECTED. Everything here talks to git through `git(args) -> { status, stdout }`, so a test (or a caller
 * with another repository) controls what git says, and `ALLOWED_GIT_COMMANDS` is the whole vocabulary: rev-parse,
 * cat-file, merge-base and log. No fetch, checkout, reset, update or write of any kind.
 *
 * CLASSIFICATION OF ONE WORD (9-40 hex characters):
 *   not-a-sha          ten or more digits and nothing else: a CI run id. Git is not asked.
 *   not-found          no object has that prefix.
 *   not-a-commit       objects have that prefix but none is a commit.
 *   ambiguous          two or more commits share the prefix. Never resolved, whatever the first would say.
 *   landed             the commit is an ancestor of the first ref (origin/main). Names the first merge on the path.
 *   landed-mirror-only an ancestor of a later ref (the mirror) but not of origin/main: work that must be visible.
 *   on-branch-only     the commit exists but is an ancestor of none of the refs.
 *   inconclusive       git failed, a ref is missing, or the repository is shallow. Never read as not-found.
 *
 * VERDICT FOR A ROW: `landed` (some word landed) > `mirror-only` > `inconclusive` > `possibly-landed` (no word
 * landed, but a commit on the first ref names the card code in its subject: rebased, squashed or cherry-picked work)
 * > `not-landed` (words exist, none landed, no subject mentions the card) > `no-candidates` (no git-resolvable word).
 * The two signals, SHA ancestry and the card code in a subject, are always reported separately and never merged.
 */
import { compareCodes } from './dispatch-validator.mjs';

export const ALLOWED_GIT_COMMANDS = Object.freeze(new Set(['rev-parse', 'cat-file', 'merge-base', 'log']));
export const DEFAULT_REFS = Object.freeze(['origin/main', 'mirror/main']);
export const VERDICTS = Object.freeze([
  'landed',
  'mirror-only',
  'inconclusive',
  'possibly-landed',
  'not-landed',
  'no-candidates',
  'invalid-row',
]);

const WORD = /(?<![0-9A-Za-z_])[0-9a-fA-F]{9,40}(?![0-9A-Za-z_])/g;
const MAX_CARD_COMMITS = 5;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Commit-like words in a text: 9-40 hex characters, lower-cased, unique, sorted. Whole UUIDs are removed first, so
 * a chat id is not read as a SHA. Non-strings give [].
 */
export function extractCandidates(text) {
  if (typeof text !== 'string') return [];
  return [...new Set((text.replace(UUID, ' ').match(WORD) ?? []).map((w) => w.toLowerCase()))].sort();
}

const lines = (stdout) =>
  String(stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const inconclusive = (token, detail) => ({ token, classification: 'inconclusive', detail, landedOn: [] });

/** Run one git command through the injected runner, refusing anything outside ALLOWED_GIT_COMMANDS. */
export function call(git, args) {
  if (!ALLOWED_GIT_COMMANDS.has(args[0])) throw new Error(`git command not allowed: ${args[0]}`);
  return git(args);
}

/**
 * Resolve one word. Never throws for git failure: a failure is an `inconclusive` result with the reason.
 * A word of ten or more digits is asked of git like any other (a real abbreviation can be all digits); it is a
 * CI run id only when no object has that prefix. In a `shallow` repository a missing object or ancestry answer
 * proves nothing, so everything git could know is `inconclusive` except that run-id case.
 */
export function classifyCandidate(token, git, refs = DEFAULT_REFS, { shallow = false } = {}) {
  const word = String(token).toLowerCase();
  // Only a hex word may reach git: a word that could be read as an option (or any non-hex text) never does.
  if (!/^[0-9a-f]{9,40}$/.test(word))
    return { token: word, classification: 'not-a-sha', detail: 'invalid-token', landedOn: [] };
  const digitsOnly = /^\d{10,}$/.test(word);
  try {
    const found = call(git, ['rev-parse', `--disambiguate=${word}`]);
    if (found.status !== 0) return inconclusive(word, `rev-parse failed (${found.status})`);
    const objects = lines(found.stdout);
    if (objects.length === 0) {
      if (digitsOnly) return { token: word, classification: 'not-a-sha', detail: 'ci-run-id', landedOn: [] };
      return shallow
        ? inconclusive(word, 'shallow-repository')
        : { token: word, classification: 'not-found', landedOn: [] };
    }
    if (shallow) return inconclusive(word, 'shallow-repository');
    const commits = [];
    for (const object of objects) {
      const type = call(git, ['cat-file', '-t', object]);
      if (type.status !== 0) return inconclusive(word, `cat-file failed (${type.status})`);
      if (type.stdout.trim() === 'commit') commits.push(object);
    }
    if (commits.length === 0) return { token: word, classification: 'not-a-commit', landedOn: [] };
    if (commits.length > 1) {
      return { token: word, classification: 'ambiguous', candidates: [...commits].sort(), landedOn: [] };
    }
    const commit = commits[0];
    const landedOn = [];
    for (const ref of refs) {
      const result = call(git, ['merge-base', '--is-ancestor', commit, ref]);
      if (result.status === 0) landedOn.push(ref);
      else if (result.status !== 1) return inconclusive(word, `merge-base against ${ref} failed (${result.status})`);
    }
    const subjectResult = call(git, ['log', '-1', '--format=%s', commit]);
    if (subjectResult.status !== 0) return inconclusive(word, `log -1 failed (${subjectResult.status})`);
    const subject = lines(subjectResult.stdout)[0] ?? null;
    let introducedBy = null;
    if (landedOn.length > 0) {
      // The first-parent line of the landing ref is the history of main itself. The earliest commit on it that
      // contains `commit` is the merge that brought it in, unless that commit's FIRST parent is `commit`: then
      // `commit` is on the line already and landed as itself (the next commit on the line is unrelated to it).
      const path = call(git, [
        'log',
        '--first-parent',
        '--ancestry-path',
        '--reverse',
        '--format=%H%x09%P%x09%s',
        `${commit}..${landedOn[0]}`,
      ]);
      if (path.status !== 0) return inconclusive(word, `log --first-parent failed (${path.status})`);
      const earliest = lines(path.stdout)[0];
      if (earliest) {
        const [sha, parents = '', ...subjectParts] = earliest.split('\t');
        if (parents.split(' ')[0] !== commit) introducedBy = { sha, subject: subjectParts.join('\t') };
      }
    }
    const classification =
      landedOn.length === 0 ? 'on-branch-only' : landedOn[0] === refs[0] ? 'landed' : 'landed-mirror-only';
    return { token: word, classification, commit, landedOn, introducedBy, subject };
  } catch (error) {
    return inconclusive(word, error instanceof Error ? error.message : String(error));
  }
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function cardCommitsOf(code, git, ref) {
  const result = call(git, [
    'log',
    ref,
    '--extended-regexp',
    '-i',
    `--grep=${escapeRegex(code)}([^0-9]|$)`,
    '--format=%H%x09%s',
    '-n',
    String(MAX_CARD_COMMITS),
  ]);
  if (result.status !== 0) return { error: `log --grep failed (${result.status})` };
  return {
    commits: lines(result.stdout).map((line) => {
      const [sha, ...subject] = line.split('\t');
      return { sha, subject: subject.join('\t') };
    }),
  };
}

function wordsOf(row) {
  const words = new Set(extractCandidates(row.evidence));
  if (Array.isArray(row.evidenceWords)) {
    for (const w of row.evidenceWords)
      if (typeof w === 'string' && /^[0-9a-fA-F]{9,40}$/.test(w)) words.add(w.toLowerCase());
  }
  return [...words].sort();
}

function verdictOf(candidates, cardCommits, reasons) {
  const classes = candidates.map((c) => c.classification);
  if (classes.includes('landed')) return 'landed';
  if (classes.includes('landed-mirror-only')) {
    reasons.push('mirror-only');
    return 'mirror-only';
  }
  if (classes.includes('inconclusive')) return 'inconclusive';
  if (classes.includes('ambiguous')) reasons.push('ambiguous-candidate');
  if (cardCommits.length > 0) return 'possibly-landed';
  if (classes.includes('ambiguous')) return 'inconclusive';
  if (classes.some((c) => c !== 'not-a-sha')) return 'not-landed';
  return 'no-candidates';
}

/**
 * Reconcile `input.rows` ({ code, state?, evidence?, evidenceWords? }) against git. Pure apart from the injected
 * `git`; the input is not modified; the same input and the same repository give the same report.
 */
export function reconcileRows(input, git, options = {}) {
  if (typeof input !== 'object' || input === null || !Array.isArray(input.rows)) {
    throw new TypeError('reconcile-report: input must be an object with a rows array');
  }
  for (const [i, row] of input.rows.entries()) {
    if (typeof row !== 'object' || row === null) throw new TypeError(`reconcile-report: rows[${i}] must be an object`);
  }
  const refs = options.refs ?? DEFAULT_REFS;
  if (
    !Array.isArray(refs) ||
    refs.length === 0 ||
    refs.some((r) => typeof r !== 'string' || r === '' || r.startsWith('-'))
  ) {
    throw new TypeError('reconcile-report: refs must be a non-empty array of ref names that do not start with "-"');
  }
  const grepRef = options.grepRef ?? refs[0];
  if (typeof grepRef !== 'string' || grepRef === '' || grepRef.startsWith('-')) {
    throw new TypeError('reconcile-report: grepRef must be a ref name that does not start with "-"');
  }

  let shallow;
  try {
    const probe = call(git, ['rev-parse', '--is-shallow-repository']);
    shallow = probe.status !== 0 || probe.stdout.trim() !== 'false';
  } catch {
    shallow = true; // cannot tell: fail closed
  }

  const cache = new Map();
  const classify = (word) => {
    if (!cache.has(word)) cache.set(word, classifyCandidate(word, git, refs, { shallow }));
    return cache.get(word);
  };

  const rows = input.rows.map((row) => {
    const code = typeof row.code === 'string' && row.code !== '' ? row.code : null;
    const state = typeof row.state === 'string' ? row.state : null;
    if (code === null) {
      return { code, state, verdict: 'invalid-row', candidates: [], cardCommits: [], reasons: ['missing-code'] };
    }
    const candidates = wordsOf(row).map(classify);
    const reasons = [];
    if (shallow && candidates.some((c) => c.classification === 'inconclusive')) reasons.push('shallow-repository');
    for (const c of candidates) {
      if (c.classification === 'inconclusive' && c.detail !== 'shallow-repository')
        reasons.push(`git-error:${c.detail}`);
    }
    let cardCommits = [];
    if (!shallow) {
      try {
        const found = cardCommitsOf(code, git, grepRef);
        if (found.error) reasons.push(`git-error:${found.error}`);
        else cardCommits = found.commits;
      } catch (error) {
        reasons.push(`git-error:${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const verdict = verdictOf(candidates, cardCommits, reasons);
    return { code, state, verdict, candidates, cardCommits, reasons: [...new Set(reasons)].sort() };
  });

  rows.sort((a, b) => {
    if (a.code === null || b.code === null) return a.code === null ? (b.code === null ? 0 : 1) : -1;
    return compareCodes(a.code, b.code);
  });
  const counts = { rows: rows.length };
  for (const v of VERDICTS) counts[v] = rows.filter((r) => r.verdict === v).length;
  return { shallow, refs: [...refs], grepRef, counts, rows };
}

const csvCell = (value) => {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** One line per row: code,state,verdict,candidates,card_commits,reasons. */
export function reconcileToCsv(report) {
  const out = ['code,state,verdict,candidates,card_commits,reasons'];
  for (const r of report.rows) {
    out.push(
      [
        r.code,
        r.state,
        r.verdict,
        r.candidates.map((c) => `${c.token}:${c.classification}`).join(' | '),
        r.cardCommits.map((c) => c.sha.slice(0, 9)).join(' | '),
        r.reasons.join(' | '),
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return `${out.join('\n')}\n`;
}
