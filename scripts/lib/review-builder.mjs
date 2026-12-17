/**
 * Build a ticket review spec from git: which commit is the candidate, what diff the reviewers read, who wrote it, and
 * which sessions contributed (so the independent paid reviewer can be checked against them).
 *
 * A ticket is found by `PEWORK-<n>` in commit messages (or a `task/pework-<n>-...` merge subject) on the given ref. The
 * candidate is the newest such commit; the material is the net diff of the files those commits touched, from before the
 * oldest to the candidate. The material is bounded and the
 * packet is marked truncated by buildPacket when it does not fit, so a partial diff can never become a PASS.
 */

import { execFileSync } from 'node:child_process';

import { PacketError, knownFamily } from './review-packet.mjs';

const TICKET = /^PEWORK-([A-Za-z0-9]+)$/;
export const MAX_MATERIAL_BYTES = 120_000;
export const MAX_COMMITS = 40;
export const MAX_FILES = 300;

export const gitRunner =
  (repo) =>
  (args, { maxBuffer = 64 * 1024 * 1024 } = {}) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer });

/** `Co-Authored-By: Claude Sonnet 5.5 <...>` -> a name the family map knows; anything else -> human:<name>. */
export function authorFromTrailer(name) {
  const text = String(name ?? '').trim();
  const lowered = text.toLowerCase();
  if (/\bclaude\b|\bsonnet\b|\bopus\b|\bhaiku\b|\bfable\b/.test(lowered)) return 'claude-sonnet-5-5';
  if (/\bgpt\b|\bcodex\b|\bopenai\b|\bchatgpt\b/.test(lowered)) return 'openai/gpt-5';
  if (/\bgemini\b/.test(lowered)) return 'google/gemini';
  if (/\bsolar[\s-]*mini\b/.test(lowered)) return 'upstage/solar-mini';
  if (/\bkilo\b/.test(lowered)) return 'human:kilo';
  // any other family the reviewer routes can have (qwen, deepseek, glm, kimi, llama, mistral, grok, gemma, ...)
  const id = lowered.replace(/\s+/g, '-');
  if (knownFamily(id) !== null && !id.startsWith('human:')) return id;
  const slug = lowered.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `human:${slug || 'unknown'}`;
}

/** Authors (model families or human:*) and chat ids from the commit message trailers. */
export function trailersOf(message) {
  const authors = new Set();
  const chats = new Set();
  for (const line of String(message).split('\n')) {
    const co = /^Co-Authored-By:\s*(.+?)\s*(?:<.*)?$/i.exec(line);
    if (co) authors.add(authorFromTrailer(co[1]));
    const chat = /^Chat:\s*([0-9a-f-]{36})\s*$/i.exec(line);
    if (chat) chats.add(`chat:${chat[1].toLowerCase()}`);
  }
  return { authors: [...authors], chats: [...chats] };
}

const accountOf = (name) =>
  `git-author:${
    String(name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'unknown'
  }`;

/** `git` with literal pathspecs: a file named like pathspec magic or with odd characters is still just a file. */
const literal = (git) => (args, options) => git(['--literal-pathspecs', ...args], options);

/**
 * Does this commit belong to the ticket? Its subject names the ticket, or a trailer line does (`Ticket:`, `Work-Item:`,
 * `Task:`, `Card:`, `Refs:`). A passing mention in the body ("depends on PEWORK-10") does not count.
 */
function namesTicket(n, subject, body) {
  const named = new RegExp(`(?:PEWORK-${n}(?![0-9A-Za-z])|task/pework-${n}-)`, 'i');
  if (named.test(subject)) return true;
  return String(body)
    .split('\n')
    .some((line) => /^(?:ticket|work-item|task|card|refs?):/i.test(line) && named.test(line));
}

/** Commits on `ref` that name the ticket, newest first, merge or not. Fields are read one at a time: no delimiter to forge. */
export function ticketCommits(git, code, ref = 'main') {
  const match = TICKET.exec(String(code));
  if (!match) throw new PacketError('invalid-key', `ticket code must look like PEWORK-n, got ${String(code)}`);
  if (typeof ref !== 'string' || ref.startsWith('-') || /[\s\0]/.test(ref))
    throw new PacketError('invalid-key', `ref must be a branch name or commit, got ${JSON.stringify(ref)}`);
  const n = match[1];
  // git's ERE has no look-ahead, so ask broadly and apply the number boundary here (PEWORK-27 must not match PEWORK-274)
  const shas = git([
    'log',
    '-i',
    `--grep=PEWORK-${n}`,
    `--grep=task/pework-${n}-`,
    '--format=%H',
    '--end-of-options',
    ref,
  ])
    .split('\n')
    .filter((sha) => /^[0-9a-f]{40,64}$/.test(sha));
  const commits = [];
  for (const sha of shas) {
    const [parents = '', authorName = '', subject = ''] = git(['show', '-s', '--format=%P%n%an%n%s', sha]).split('\n');
    const body = git(['show', '-s', '--format=%B', sha]);
    if (namesTicket(n, subject, body))
      commits.push({ sha, parents: parents.split(' ').filter(Boolean), authorName, subject, body });
  }
  return commits;
}

/**
 * The spec for `enqueue-ticket`: `{ code, attempt, candidate, title, authors, contributors, material, landing, bounded }`.
 * `attempt` is the board's implementation attempt (default 1); `acceptance` comes from the ticket, supplied by the caller.
 * `bounded` is true whenever any part of the change is not in the material (too many commits, too many files, too many
 * bytes): the packet is then marked truncated and no reviewer can PASS it.
 */
export function buildTicketSpec(
  rawGit,
  code,
  { ref = 'main', attempt = 1, acceptance = '', title = '', maxCommits = MAX_COMMITS, maxFiles = MAX_FILES } = {}
) {
  const git = literal(rawGit);
  const all = ticketCommits(rawGit, code, ref);
  if (all.length === 0) throw new PacketError('needs-provenance', `no commit on ${ref} names ${code}`);
  const commits = all.slice(0, maxCommits);
  const newest = all[0];
  const oldest = commits.at(-1);
  const emptyTree = () => git(['hash-object', '-t', 'tree', '/dev/null']).trim();
  const baseOf = (c) => c.parents[0] ?? emptyTree();
  // The net effect of the ticket's commits on the files they touched: reverts cancel, follow-ups are folded in, and the
  // candidate (the newest commit) is exactly the state the diff ends at.
  const files = new Set();
  for (const c of commits) {
    for (const name of git(['diff', '--name-only', '-z', baseOf(c), c.sha]).split('\0')) if (name) files.add(name);
  }
  const everyFile = [...files].sort();
  const listed = everyFile.slice(0, maxFiles);
  const reasons = [];
  if (all.length > commits.length) reasons.push(`${all.length - commits.length} older commit(s) not read`);
  if (everyFile.length > listed.length) reasons.push(`${everyFile.length - listed.length} file(s) not read`);
  const landing = `net change of ${commits.length} commit(s) over ${listed.length} file(s)`;
  const history = [...commits].reverse().map((c) => `${c.sha.slice(0, 9)} ${c.subject}`);
  let material = [
    `${code}: ${landing}; the candidate is ${newest.sha}.`,
    'Commits that name the ticket, oldest first:',
    ...history,
    '',
    git(['diff', '--no-color', '-M', baseOf(oldest), newest.sha, '--', ...listed]),
  ].join('\n');
  if (Buffer.byteLength(material, 'utf8') > MAX_MATERIAL_BYTES) {
    reasons.push(`material cut at ${MAX_MATERIAL_BYTES} bytes`);
    material = material.slice(0, MAX_MATERIAL_BYTES);
  }
  const bounded = reasons.length > 0;
  if (bounded) material = `${material}\n[material INCOMPLETE: ${reasons.join('; ')}]`;
  const trailers = all.map((c) => trailersOf(c.body));
  const authors = [...new Set(trailers.flatMap((t) => t.authors))];
  // a commit made by an account that is itself a model name counts as that model's work; otherwise a human
  for (const c of all) {
    const named = authorFromTrailer(c.authorName);
    if (!named.startsWith('human:') && !authors.includes(named)) authors.push(named);
  }
  if (!authors.some((a) => a.startsWith('human:')) && authors.length === 0) authors.push('human:unknown');
  // who touched the change: the sessions named in Chat: trailers and the git accounts that committed it
  const contributors = [...new Set([...trailers.flatMap((t) => t.chats), ...all.map((c) => accountOf(c.authorName))])];
  return {
    code,
    attempt,
    candidate: newest.sha,
    title: title || newest.subject,
    authors,
    contributors: contributors.slice(0, 40),
    acceptance,
    material,
    landing,
    bounded,
    boundedBecause: reasons,
    commits: all.map((c) => c.sha),
  };
}
