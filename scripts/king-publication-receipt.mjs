#!/usr/bin/env node
/**
 * PEWORK-2222: print the King statement that records what was accepted for one card, or that it is published. The
 * dependency gate (public.dependency_publication_blockers) releases dependents only on both.
 *
 *   node scripts/king-publication-receipt.mjs scope   --ticket PEWORK-n --attempt N --rework-event N --replaces N
 *        --candidate <full sha> --recorded-by <agent uuid> --path <repo path> [--path ...] [--repo PATH]
 *   node scripts/king-publication-receipt.mjs receipt --ticket PEWORK-n --attempt N --scope N --replaces N
 *        --candidate <full sha> --recorded-by <agent uuid> --path <repo path> [--path ...] [--repo PATH]
 *
 * `scope` is for the reviewer: the accepted commit, its tree and the git entry of every named path. `receipt` is for
 * the publisher, after the paired publication, with the commit and paths of that scope. Read the numbers from King
 * before running either (docs/KING-DISPATCH-VALIDATOR.md), so that the git observation is newer than the card they
 * describe: the database refuses the statement if the card has moved since, or a receipt is not for its current scope.
 *
 * Read-only: `git remote -v`, `ls-remote`, `merge-base`, `rev-parse` and `ls-tree`; no fetch, push or database
 * connection. A receipt is printed only when canonical origin/main and mirror/main both contain the candidate and every
 * named path is still, at both tips, exactly what the candidate has. Anything unobservable is a refusal. CI is recorded
 * elsewhere and is not consulted. The database owner runs the printed statement, in its own transaction. Both remotes
 * must be the github.com repositories: a local copy or another host proves nothing about publication. Exit status:
 * 0 printed, 1 refused, 2 usage.
 */
import { resolve } from 'node:path';

import { createGit, gitAncestry, observeRemote } from './delivery-receipt.mjs';
import { mainRemotes } from './king-landed.mjs';
import { buildDeliveryReceipt } from './lib/delivery-receipt.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';

const USAGE =
  'usage: node scripts/king-publication-receipt.mjs (scope --rework-event N | receipt --scope N) --ticket PEWORK-n ' +
  '--attempt N --replaces N --candidate <sha> --recorded-by <agent uuid> --path <repo path> [--path ...] [--repo PATH]\n';
// What the receipt asserts. Another publication policy needs another name, and the database has to be taught it.
const POLICY = 'paired-main/1';
const GITHUB = String.raw`^(?:git@github\.com:|ssh://git@github\.com/|https://github\.com/)`;
const CANONICAL_URL = new RegExp(String.raw`${GITHUB}drguz69/lightshopy\.com(?:\.git)?/?$`, 'i');
const MIRROR_URL = new RegExp(String.raw`${GITHUB}Bohdanus/ph(?:\.git)?/?$`, 'i');
const TICKET = /^PEWORK-[1-9][0-9]{0,15}$/;
const ATTEMPT = /^(0|[1-9][0-9]{0,8})$/;
const KING_ID = /^(0|[1-9][0-9]{0,17})$/;
const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// No quote, backslash or control character, so a path is safe inside the printed statement.
const PATH = /^(?!-)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9_.@+ ()[\]-]+(?:\/[A-Za-z0-9_.@+ ()[\]-]+)*$/;

const BASIS = { scope: 'rework-event', receipt: 'scope' };
const VALUE_FLAGS = ['ticket', 'attempt', 'candidate', 'replaces', 'recorded-by', 'repo'];

export function parseArgs([mode, ...argv]) {
  if (!Object.hasOwn(BASIS, mode ?? '')) return null;
  const basis = BASIS[mode];
  const flags = { mode, path: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]?.replace(/^--/, '');
    const value = argv[i + 1];
    if (!argv[i].startsWith('--') || value === undefined) return null;
    if (name === 'path') flags.path.push(value);
    else if ((name === basis || VALUE_FLAGS.includes(name)) && flags[name] === undefined) flags[name] = value;
    else return null;
  }
  const valid =
    TICKET.test(flags.ticket ?? '') &&
    ATTEMPT.test(flags.attempt ?? '') &&
    SHA.test(flags.candidate ?? '') &&
    KING_ID.test(flags[basis] ?? '') &&
    KING_ID.test(flags.replaces ?? '') &&
    UUID.test(flags['recorded-by'] ?? '') &&
    flags.path.length > 0 &&
    flags.path.every((path) => PATH.test(path));
  return valid ? flags : null;
}

/** `<mode> <type> <object id>` of exactly `path` at `sha`, or null when absent or unreadable. */
function entryAt(git, sha, path) {
  const result = git(['--literal-pathspecs', 'ls-tree', '--full-tree', sha, '--', path]);
  const [entry, name] = result.status === 0 ? result.stdout.split('\t') : [];
  return name === path ? entry : null;
}

/** `{ ok: true, manifest }` with the git entry of every named path at the candidate, or `{ ok: false, reason }`. */
function manifestOf(flags, git) {
  const entries = new Map();
  for (const path of flags.path) {
    const entry = entryAt(git, flags.candidate, path);
    if (entry === null) return { ok: false, reason: `the candidate has no such path: ${path}` };
    entries.set(path, entry);
  }
  return { ok: true, manifest: Object.fromEntries(entries) };
}

// Every value was matched against a pattern without quotes, or comes from git as an object id.
const jsonb = (value) => `'${JSON.stringify(value)}'::jsonb`;

/** What was accepted: `{ ok: true, statement }` or `{ ok: false, reason }`. */
export function scopeStatement(flags, { git }) {
  const tree = git(['rev-parse', '--verify', '--end-of-options', `${flags.candidate}^{tree}`]);
  if (tree.status !== 0 || !SHA.test(tree.stdout))
    return { ok: false, reason: 'this clone does not have the candidate commit' };
  const scope = manifestOf(flags, git);
  if (!scope.ok) return scope;
  return {
    ok: true,
    statement:
      'insert into public.accepted_scopes\n' +
      '  (work_item_code, attempt, rework_event_id, replaces_scope_id, candidate_sha, tree_sha, manifest, recorded_by)\n' +
      `values ('${flags.ticket}', ${flags.attempt}, ${flags['rework-event']}, ${flags.replaces}, '${flags.candidate}', ` +
      `'${tree.stdout}',\n  ${jsonb(scope.manifest)}, '${flags['recorded-by']}')\nreturning id as accepted_scope_id;`,
  };
}

/** The verified paired publication of an accepted scope: `{ ok: true, statement }` or `{ ok: false, reason }`. */
export function publicationStatement(flags, { git, now = new Date().toISOString() }) {
  const listing = git(['remote', '-v']);
  if (listing.status !== 0) return { ok: false, reason: 'the remotes cannot be listed' };
  const { canonical, mirror } = mainRemotes(listing.stdout);
  if (!canonical || !mirror || canonical === mirror)
    return { ok: false, reason: 'canonical origin and mirror remotes were not both found' };
  // mainRemotes falls back to a remote's name, and `remote -v` shows the address really contacted.
  const urls = new Map([...listing.stdout.matchAll(/^(\S+)\t(.+?) \(fetch\)/gm)].map(([, name, url]) => [name, url]));
  for (const [name, expected] of [
    [canonical, CANONICAL_URL],
    [mirror, MIRROR_URL],
  ]) {
    if (!expected.test(urls.get(name) ?? ''))
      return { ok: false, reason: `remote ${name} is not the github.com repository it has to be` };
  }
  const origin = observeRemote(git, canonical, now);
  const copy = observeRemote(git, mirror, now);
  const receipt = buildDeliveryReceipt({
    ticket: flags.ticket,
    candidate: flags.candidate,
    observed: { origin, mirror: copy },
    isAncestor: gitAncestry(git),
    now,
  });
  if (receipt.delivery.status !== 'delivered') {
    return {
      ok: false,
      reason:
        `the candidate is not verified on both mains: ${receipt.delivery.status} ` +
        `(origin ${receipt.endpoints.origin.state}, mirror ${receipt.endpoints.mirror.state}); fetch both remotes first`,
    };
  }
  const scope = manifestOf(flags, git);
  if (!scope.ok) return scope;
  for (const [path, entry] of Object.entries(scope.manifest)) {
    if (entryAt(git, origin.sha, path) !== entry || entryAt(git, copy.sha, path) !== entry)
      return { ok: false, reason: `changed, reverted or superseded on a published main: ${path}` };
  }
  return {
    ok: true,
    statement:
      'insert into public.publication_receipts\n' +
      '  (work_item_code, attempt, status, policy, accepted_scope_id, replaces_receipt_id, candidate_sha,\n' +
      '   origin_main_sha, mirror_main_sha, manifest, recorded_by)\n' +
      `values ('${flags.ticket}', ${flags.attempt}, 'published', '${POLICY}', ${flags.scope}, ${flags.replaces}, ` +
      `'${flags.candidate}',\n  '${origin.sha}', '${copy.sha}',\n` +
      `  ${jsonb(scope.manifest)}, '${flags['recorded-by']}')\nreturning id as receipt_id;`,
  };
}

export function main(argv, { git, out = console.log, err = console.error } = {}) {
  const flags = parseArgs(argv);
  if (!flags) {
    err(USAGE);
    return 2;
  }
  const run = git ?? createGit({ cwd: flags.repo ? resolve(flags.repo) : process.cwd() });
  const result = (flags.mode === 'scope' ? scopeStatement : publicationStatement)(flags, { git: run });
  if (!result.ok) {
    err(`refused: ${result.reason}`);
    return 1;
  }
  out(result.statement);
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
