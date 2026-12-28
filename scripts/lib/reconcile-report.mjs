import { trialClosure } from './closure-trial.mjs';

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
 * ANCESTRY IS NOT ATTRIBUTION (review PEMSG-1288). A commit being an ancestor of origin/main says only that it is in
 * history: a row can cite a base commit it merely started from, another card's commit, a commit that was later
 * reverted, or a SHA inside a blob URL. So each resolved commit also gets an `attribution` for THIS row's code:
 *   trailer        a `Ticket:` or `Work-Item:` trailer line of the commit names the code (explicit provenance). Its
 *                  value must be one code or a comma-separated list of codes; anything else is not a trailer.
 *   subject        the commit subject names the code, not negated ("Not related to PEWORK-n" does not count).
 *   merge-subject  the merge that introduced the commit names the code in its subject (landings are merge commits).
 *   other-card     the subject names other cards and not this one: a wrong-ticket citation. Codes are listed.
 *   negated        the only mentions of the code in the subject are negated.
 *   revert-commit  the cited commit is itself a revert: it undoes work, it is not the delivery.
 *   url-base       the word appears only inside a URL that is not a commit link (a /blob/<sha>/ base): a base, not a delivery.
 *   none           nothing in its message names the row.
 * A commit that is attributed but whose change was later reverted on the landing ref ("This reverts commit <sha>")
 * carries `revertedBy`. Only attributed, unreverted ancestry earns `landed`.
 *
 * VERDICT FOR A ROW, strongest first: `landed` (a word landed on the first ref AND that commit is attributed to this
 * row and not reverted) > `mirror-only` (same, but only on a later ref) > `reverted` (an attributed commit was
 * reverted; also when every commit that names the row was reverted) > `inconclusive` > `possibly-landed` (some commit
 * on the first ref names the code in its SUBJECT or a trailer and was not reverted, though no cited word delivers it:
 * rebased, squashed or cherry-picked work; a mention in a body does not count and is listed separately) > `landed-unattributed` (a cited commit is in history but nothing ties it to this
 * row) > `not-landed` (words exist, none landed) > `no-candidates` (no git-resolvable word). The two signals, SHA
 * ancestry and the card code in a message, are always reported separately and never merged silently.
 *
 * WHAT `landed` DOES NOT SAY: that the card's scope survives on main, is wired into production, was reviewed, or that
 * CI passed. Those are separate questions this read-only report does not answer (PEDEC-31 keeps them separate).
 */
import { compareCodes } from './dispatch-validator.mjs';

export const ALLOWED_GIT_COMMANDS = Object.freeze(new Set(['rev-parse', 'cat-file', 'merge-base', 'log']));
export const DEFAULT_REFS = Object.freeze(['origin/main', 'mirror/main']);
export const VERDICTS = Object.freeze([
  'landed',
  'mirror-only',
  'reverted',
  'inconclusive',
  'possibly-landed',
  'landed-unattributed',
  'not-landed',
  'no-candidates',
  'invalid-row',
]);

const WORD = /(?<![0-9A-Za-z_])[0-9a-fA-F]{9,40}(?![0-9A-Za-z_])/g;
const MAX_CARD_COMMITS = 5;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL_SPAN = /https?:\/\/[^\s<>"'`)\]]+/gi;
const COMMIT_LINK = /\/commits?\/([0-9a-f]{9,40})(?![0-9A-Za-z_])/i;

/**
 * Commit-like words in a text: 9-40 hex characters, lower-cased, unique, sorted. Whole UUIDs are removed first, so
 * a chat id is not read as a SHA. Non-strings give [].
 */
export function extractCandidates(text) {
  if (typeof text !== 'string') return [];
  return [...new Set((text.replace(UUID, ' ').match(WORD) ?? []).map((w) => w.toLowerCase()))].sort();
}

/**
 * Words of `text` that appear ONLY inside a URL that is not a commit link. `https://host/org/repo/blob/<sha>/file` names
 * the commit a file was read at (a base), not a delivery; `https://host/org/repo/commit/<sha>` cites the commit
 * itself and stays an ordinary word.
 */
export function urlBaseWords(text) {
  if (typeof text !== 'string') return new Set();
  const outside = new Set(
    extractCandidates(
      text.replace(URL_SPAN, (url) => {
        const link = COMMIT_LINK.exec(url);
        return link ? ` ${link[1]} ` : ' ';
      })
    )
  );
  return new Set(extractCandidates(text).filter((word) => !outside.has(word)));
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
      // A Notion id is a UUID without dashes: exactly 32 hex characters, and no abbreviation of a git object is asked
      // to be that long. When no object has the prefix it is an id, not a missing commit (review PEMSG-1288 #4).
      if (word.length === 32)
        return { token: word, classification: 'not-a-sha', detail: 'notion-id-shaped', landedOn: [] };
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
    const messageResult = call(git, ['log', '-1', '--format=%s%x1f%(trailers:only,unfold)', commit]);
    if (messageResult.status !== 0) return inconclusive(word, `log -1 failed (${messageResult.status})`);
    const [subjectText = '', bodyText = ''] = String(messageResult.stdout ?? '').split('\x1f');
    const subject = subjectText.split('\n')[0].trim() || null;
    const trailers = trailerCodes(bodyText);
    let introducedBy = null;
    if (landedOn.length > 0) {
      // The first-parent line of the landing ref is the history of main itself. The earliest commit on it that
      // contains `commit` is the merge that brought it in, unless that commit's FIRST parent is `commit`: then
      // `commit` is on the line already and landed as itself (the next commit on the line is unrelated to it).
      //
      // `log --first-parent --ancestry-path commit..ref` cannot answer this: git applies the first-parent walk before
      // the ancestry-path cut, so it returns nothing unless `commit` is the tip of the merged branch. So list the line
      // after `commit` (oldest first) and bisect it: "contains `commit`" never goes from true back to false along it,
      // and the tip of the landing ref contains `commit` by definition (it is an ancestor of it).
      const line = call(git, [
        'log',
        '--first-parent',
        '--reverse',
        '--format=%H%x09%P%x09%s',
        `${commit}..${landedOn[0]}`,
      ]);
      if (line.status !== 0) return inconclusive(word, `log --first-parent failed (${line.status})`);
      const entries = lines(line.stdout);
      let low = 0;
      let high = entries.length - 1;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const middleSha = entries[middle].split('\t')[0];
        const contains = call(git, ['merge-base', '--is-ancestor', commit, middleSha]);
        if (contains.status === 0) high = middle;
        else if (contains.status === 1) low = middle + 1;
        else return inconclusive(word, `merge-base against ${middleSha} failed (${contains.status})`);
      }
      const earliest = entries[low];
      if (earliest) {
        const [sha, parents = '', ...subjectParts] = earliest.split('\t');
        if (parents.split(' ')[0] !== commit) introducedBy = { sha, subject: subjectParts.join('\t') };
      }
    }
    const classification =
      landedOn.length === 0 ? 'on-branch-only' : landedOn[0] === refs[0] ? 'landed' : 'landed-mirror-only';
    const result = { token: word, classification, commit, landedOn, introducedBy, subject, trailers };
    if (landedOn.length > 0) {
      // A later commit that says "This reverts commit <sha>" for the commit, or for the merge that brought it in.
      const targets = [commit, ...(introducedBy ? [introducedBy.sha] : [])];
      const undone = call(git, [
        'log',
        landedOn[0],
        '--fixed-strings',
        ...targets.map((t) => `--grep=This reverts commit ${t}`),
        '--format=%H%x09%s',
        '-n',
        '1',
      ]);
      if (undone.status !== 0) return inconclusive(word, `log --grep (reverts) failed (${undone.status})`);
      const first = lines(undone.stdout)[0];
      if (first) {
        const [sha, ...rest] = first.split('\t');
        result.revertedBy = { sha, subject: rest.join('\t') };
      }
    }
    return result;
  } catch (error) {
    return inconclusive(word, error instanceof Error ? error.message : String(error));
  }
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const KING_CODE = /(?<![A-Za-z0-9])(?:PEWORK|PEDEC|PEMSG)-\d+(?![0-9])/gi;
const TRAILER_LINE = /^(?:Ticket|Work-Item):[ \t]*(.+?)[ \t]*$/gim;
const CODE_LIST = /^(?:PEWORK|PEDEC|PEMSG)-\d+(?:[ \t]*,[ \t]*(?:PEWORK|PEDEC|PEMSG)-\d+)*$/i;
// A negation reaches a code only through words that are still about it: "not related to", "does not fully fix",
// "except PEWORK-1 and". In "not test names alone (PEWORK-1215)" it negates the test names, not the card.
const NEGATOR = String.raw`\b(?:not|no|never|without|unrelated|except|excluding|instead of|other than|[a-z]+n't)\b`;
// Words that speak of delivering a card. Only after one of these does a negation reach into a "(PEWORK-n)" tag.
// Not "close": in an editor a dialog or a path closes, so "no longer closes (PEWORK-n)" describes the behaviour.
const DELIVERS =
  'fix|fixes|fixed|resolve|resolves|resolved|solve|solves|solved|address|addresses|addressed|deliver|delivers|' +
  'delivered|implement|implements|implemented|complete|completes|completed|finish|finishes|done|finished|part|' +
  'related|relevant';
const LINKING =
  DELIVERS +
  '|close|closes|closed|closing|out|full|proper|real|' +
  'connected|same|to|of|for|with|from|in|as|a|an|the|this|that|any|do|does|did|be|been|is|yet|fully|longer|actually|' +
  'entirely|completely|quite|really|still|currently|directly|partially|fixing|change|changes|changed|changing|touch|' +
  'touches|touched|touching|include|includes|included|including|cover|covers|covered|ticket|card|work';
const WORDS = String.raw`(?:\s+(?:${LINKING})\b)*`;
const CODES = String.raw`\s*:?\s*(?:(?:PEWORK|PEDEC|PEMSG)-\d+\s*(?:,|\band\b|\bor\b|\bnor\b)\s*)*$`;
const NEGATION_BEFORE = new RegExp(NEGATOR + WORDS + CODES, 'i');
const NEGATED_TAG = new RegExp(String.raw`${NEGATOR}${WORDS}\s+(?:${DELIVERS})\b${WORDS}\s*\(` + CODES, 'i');
const NEGATION_WINDOW = 80;

/** Read codes from Git-extracted trailer lines. Each value must be a complete explicit code list. */
export function trailerCodes(body) {
  const found = new Set();
  for (const line of String(body ?? '').matchAll(TRAILER_LINE)) {
    if (!CODE_LIST.test(line[1])) continue;
    for (const code of line[1].match(KING_CODE)) found.add(code.toUpperCase());
  }
  return [...found].sort();
}

/** The card codes named anywhere in a text, upper case, unique, sorted. */
export function codesNamed(text) {
  return [...new Set((String(text ?? '').match(KING_CODE) ?? []).map((c) => c.toUpperCase()))].sort();
}

/** True when `text` names `code` at least once without a negation that applies to it. */
export function namesCodePositively(text, code) {
  const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(code)}(?![A-Za-z0-9_])`, 'gi');
  const source = String(text ?? '');
  for (const hit of source.matchAll(re)) {
    const before = source.slice(Math.max(0, hit.index - NEGATION_WINDOW), hit.index);
    if (!NEGATION_BEFORE.test(before) && !NEGATED_TAG.test(before)) return true;
  }
  return false;
}

const namesCodeAtAll = (text, code) =>
  new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(code)}(?![A-Za-z0-9_])`, 'i').test(String(text ?? ''));

const POSITIVE = new Set(['trailer', 'subject', 'merge-subject']);

/**
 * What ties one resolved commit to the row `code`: see the header. Pure; the commit facts come from classifyCandidate.
 * `urlBase` is true when the row cites this word only inside a non-commit URL.
 */
export function attributionOf(code, candidate, { urlBase = false } = {}) {
  const subject = candidate.subject ?? '';
  const reverted = candidate.revertedBy ? { revertedBy: candidate.revertedBy } : {};
  const done = (kind, extra = {}) => ({ kind, attributed: POSITIVE.has(kind), ...extra, ...reverted });
  if (candidate.commit === undefined) return done('none');
  if (urlBase) return done('url-base');
  if (/^revert\b/i.test(subject)) return done('revert-commit');
  const wanted = String(code).toUpperCase();
  if ((candidate.trailers ?? []).includes(wanted)) return done('trailer');
  if (namesCodePositively(subject, code)) return done('subject');
  if (candidate.introducedBy && namesCodePositively(candidate.introducedBy.subject, code)) return done('merge-subject');
  if (namesCodeAtAll(subject, code) || namesCodeAtAll(candidate.introducedBy?.subject, code)) return done('negated');
  const others = [...new Set([...codesNamed(subject), ...(candidate.trailers ?? [])])].filter((c) => c !== wanted);
  if (others.length > 0) return done('other-card', { codes: others });
  return done('none');
}

const SEARCH_LIMIT = 50;

// A merge that brings main into a branch carries the branch's card but delivers nothing of its own.
// Only words that qualify which main may stand between the verb and it, so "Merge the main menu fix" is not one.
export const SYNC_MERGE =
  /^(?:merge:\s*(?:(?:merge|sync)\s+)?|(?:merge|sync)\s+)(?:(?:the\s+(?:latest|current)|latest|current|local|canonical|published|protected|designated|remote-tracking|branch|origin|mirror)\s+)*'?(?:(?:origin|mirror)\/)?main(?![-\w/])|^sync\b(?:(?!\binto\b).)*\bwith\s+(?:(?:latest|current|published|protected|canonical|origin|mirror)\s+)*(?:(?:origin|mirror)\/)?main$/i;
const isSync = (commit) => commit.merge === true && SYNC_MERGE.test(commit.subject);

const recordsOf = (stdout) =>
  String(stdout ?? '')
    .split('\x1e')
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record.trim() !== '')
    .map((record) => record.split('\x1f'));

/** The commits a merge brought in, itself included. Nothing for a commit that is not a merge or cannot be read. */
function broughtBy(sha, git) {
  const parents = call(git, ['log', '-1', '--format=%P', sha]);
  if (
    parents.status !== 0 ||
    !String(parents.stdout ?? '')
      .trim()
      .includes(' ')
  )
    return [];
  const brought = call(git, ['log', '--format=%H', `${sha}^1..${sha}`]);
  return brought.status === 0 ? lines(brought.stdout).map((line) => line.trim()) : [];
}

/**
 * Sets `revertedBy` on the commits a later commit on `revs` undid: by name, or by reverting the merge that brought one
 * in. A merge is undone too when the naming commits it brought are, or when it brought none that name the card and
 * something it brought was reverted later. `contested` marks one whose revert was itself reverted: messages cannot say
 * where that left it. Returns an error text, or nothing.
 */
function markUndone(commits, git, revs) {
  const found = call(git, [
    'log',
    ...revs,
    '--fixed-strings',
    '--grep=This reverts commit',
    '--format=%H%x1f%s%x1f%b%x1e',
  ]);
  if (found.status !== 0) return `log --grep (reverts) failed (${found.status})`;
  const revertOf = new Map();
  for (const [sha = '', subject = '', body = ''] of recordsOf(found.stdout)) {
    for (const target of body.matchAll(/This reverts commit ([0-9a-f]{40})/g)) {
      if (!revertOf.has(target[1])) revertOf.set(target[1], { sha: sha.trim(), subject: subject.trim() });
    }
  }
  if (revertOf.size === 0) return;
  const undo = (commit, revert) => {
    if (commit.revertedBy || !revert) return;
    if (revertOf.has(revert.sha)) commit.contested = true;
    else commit.revertedBy = revert;
  };
  for (const commit of commits) undo(commit, revertOf.get(commit.sha));
  for (const [target, revert] of revertOf) {
    const brought = new Set(broughtBy(target, git));
    for (const commit of commits) if (brought.has(commit.sha)) undo(commit, revert);
  }
  // Oldest first, so that an outer merge sees what was decided about an inner one.
  for (const merge of commits.filter((commit) => commit.merge && !isSync(commit)).reverse()) {
    const brought = new Set(broughtBy(merge.sha, git));
    brought.delete(merge.sha);
    // An attempt reverted inside the same branch says nothing about what the branch delivered in the end.
    const named = commits.filter((commit) => brought.has(commit.sha) && !brought.has(commit.revertedBy?.sha));
    if (named.some((commit) => !commit.revertedBy && !commit.contested)) continue;
    if (named.some((commit) => commit.contested)) {
      merge.contested = true;
      continue;
    }
    // A revert the merge brought along is part of the work; only one made after it counts.
    const later = [...brought].map((sha) => revertOf.get(sha)).find((revert) => revert && !brought.has(revert.sha));
    undo(merge, named[0]?.revertedBy ?? later);
  }
}

/**
 * Commits on `ref` whose message mentions the card code, sorted newest first by git. Each is classified by WHERE the
 * code is: the subject or a trailer ties the commit to the card (`commits`); a mention anywhere else in the body
 * ("Not related to PEWORK-n") does not (`mentions`). A revert never counts, and neither does a negated subject.
 * `ref` may also be a list of revision arguments, to search several refs at once.
 */
export function cardCommitsOf(code, git, ref) {
  const revs = [ref].flat();
  const result = call(git, [
    'log',
    ...revs,
    '--extended-regexp',
    '-i',
    `--grep=${escapeRegex(code)}([^0-9]|$)`,
    '--format=%H%x1f%s%x1f%(trailers:only,unfold)%x1f%P%x1e',
    '-n',
    String(SEARCH_LIMIT),
  ]);
  if (result.status !== 0) return { error: `log --grep failed (${result.status})` };
  const commits = [];
  const mentions = [];
  const wanted = String(code).toUpperCase();
  const records = recordsOf(result.stdout);
  for (const [sha = '', subject = '', body = '', parents = ''] of records) {
    const entry = { sha: sha.trim(), subject: subject.trim() };
    const ties =
      // `Reapply "..."` is git's subject for a revert of a revert; a hand-written "Reapply the filter" is work.
      !/^(?:revert\b|reapply ")/i.test(entry.subject) &&
      (trailerCodes(body).includes(wanted) || namesCodePositively(entry.subject, code));
    (ties ? commits : mentions).push(
      ties ? { ...entry, via: trailerCodes(body).includes(wanted) ? 'trailer' : 'subject' } : entry
    );
    if (ties && parents.trim().includes(' ')) commits.at(-1).merge = true;
  }
  // A sync merge stands in only when nothing else names the card.
  const delivering = commits.some((commit) => !isSync(commit)) ? commits.filter((commit) => !isSync(commit)) : commits;
  if (delivering.length > 0) {
    const error = markUndone(delivering, git, revs);
    if (error) return { error };
  }
  const kept = delivering.slice(0, MAX_CARD_COMMITS).map(({ merge: _merge, ...commit }) => commit);
  return {
    commits: kept,
    mentions: mentions.slice(0, MAX_CARD_COMMITS),
    truncated: records.length >= SEARCH_LIMIT,
    // More hits than are listed: only the newest MAX_CARD_COMMITS of each kind are kept, so say so.
    capped: delivering.length > MAX_CARD_COMMITS || mentions.length > MAX_CARD_COMMITS,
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
  const landedKinds = new Set(['landed', 'landed-mirror-only']);
  const attributedAmong = (cls) => candidates.filter((c) => c.classification === cls && c.attribution?.attributed);
  const live = (list) => list.filter((c) => !c.attribution.revertedBy);
  if (live(attributedAmong('landed')).length > 0) return 'landed';
  if (live(attributedAmong('landed-mirror-only')).length > 0) {
    reasons.push('mirror-only');
    return 'mirror-only';
  }
  const reverted = candidates.filter(
    (c) => landedKinds.has(c.classification) && c.attribution?.attributed && c.attribution.revertedBy
  );
  if (reverted.length > 0) {
    reasons.push('attributed-commit-reverted');
    return 'reverted';
  }
  const classes = candidates.map((c) => c.classification);
  if (classes.includes('inconclusive')) return 'inconclusive';
  if (classes.includes('ambiguous')) reasons.push('ambiguous-candidate');
  if (cardCommits.some((c) => !c.revertedBy)) return 'possibly-landed';
  if (cardCommits.length > 0) {
    reasons.push('card-commit-reverted');
    return 'reverted';
  }
  const unattributed = candidates.filter((c) => landedKinds.has(c.classification));
  if (unattributed.length > 0) {
    for (const c of unattributed) reasons.push(`unattributed:${c.attribution?.kind ?? 'none'}`);
    return 'landed-unattributed';
  }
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

  // Freshness receipt (review PEMSG-1288 #3): the commit each ref pointed at when this report was made.
  const refTips = {};
  for (const ref of new Set([...refs, grepRef])) {
    try {
      const tip = call(git, ['rev-parse', '--verify', '--quiet', ref]);
      refTips[ref] = tip.status === 0 ? tip.stdout.trim() || null : null;
    } catch {
      refTips[ref] = null;
    }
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
      return {
        code,
        state,
        verdict: 'invalid-row',
        candidates: [],
        cardCommits: [],
        mentions: [],
        reasons: ['missing-code'],
      };
    }
    const urlBase = urlBaseWords(row.evidence);
    const candidates = wordsOf(row).map((word) => {
      const resolved = classify(word);
      return { ...resolved, attribution: attributionOf(code, resolved, { urlBase: urlBase.has(word) }) };
    });
    const reasons = [];
    if (shallow && candidates.some((c) => c.classification === 'inconclusive')) reasons.push('shallow-repository');
    for (const c of candidates) {
      if (c.classification === 'inconclusive' && c.detail !== 'shallow-repository')
        reasons.push(`git-error:${c.detail}`);
    }
    let cardCommits = [];
    let mentions = [];
    if (!shallow) {
      try {
        const found = cardCommitsOf(code, git, grepRef);
        if (found.error) reasons.push(`git-error:${found.error}`);
        else {
          cardCommits = found.commits;
          mentions = found.mentions;
          if (found.truncated) reasons.push('card-search-truncated');
          if (found.capped) reasons.push('card-hits-capped');
        }
      } catch (error) {
        reasons.push(`git-error:${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const verdict = verdictOf(candidates, cardCommits, reasons);
    return {
      code,
      state,
      verdict,
      candidates,
      cardCommits,
      mentions,
      reasons: [...new Set(reasons)].sort(),
      ...(Object.hasOwn(row, 'closureTrial') ? { closureTrial: trialClosure(code, row.closureTrial) } : {}),
    };
  });

  rows.sort((a, b) => {
    if (a.code === null || b.code === null) return a.code === null ? (b.code === null ? 0 : 1) : -1;
    return compareCodes(a.code, b.code);
  });
  const counts = { rows: rows.length };
  for (const v of VERDICTS) counts[v] = rows.filter((r) => r.verdict === v).length;
  return { shallow, refs: [...refs], grepRef, refTips, counts, rows };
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
        r.candidates
          .map((c) => `${c.token}:${c.classification}${c.attribution ? `[${c.attribution.kind}]` : ''}`)
          .join(' | '),
        r.cardCommits.map((c) => c.sha.slice(0, 9)).join(' | '),
        r.reasons.join(' | '),
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return `${out.join('\n')}\n`;
}
