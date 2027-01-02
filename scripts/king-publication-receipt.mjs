#!/usr/bin/env node
/**
 * PEWORK-2222: print the King statement that records one card's verified paired publication. The dependency gate
 * (public.dependency_publication_blockers) releases dependents only on such a row.
 *
 *   node scripts/king-publication-receipt.mjs --ticket PEWORK-n --attempt N --candidate <full sha>
 *        --rework-event N --replaces N --recorded-by <agent uuid> --path <repo path> [--path ...] [--repo PATH]
 *
 * Read --rework-event and --replaces from King before running this (docs/KING-DISPATCH-VALIDATOR.md), so that the git
 * observation is newer than the card they describe. The database refuses the statement if either has moved since.
 *
 * Read-only: `git remote -v`, `ls-remote`, `merge-base` and `ls-tree`; no fetch, push or database connection. It prints
 * a statement only when canonical origin/main and mirror/main both contain the candidate and every named path is still,
 * at both tips, exactly what the candidate has. Anything unobservable is a refusal. CI is recorded elsewhere and is not
 * consulted. The publisher runs the printed statement as the database owner, in its own transaction. The receipt
 * replaces the card's earlier ones, so name every path still published. Both remotes must be the github.com
 * repositories: a local copy or another host proves nothing about publication. Exit status: 0 printed, 1 refused,
 * 2 usage.
 */
import { resolve } from 'node:path';

import { createGit, gitAncestry, observeRemote } from './delivery-receipt.mjs';
import { mainRemotes } from './king-landed.mjs';
import { buildDeliveryReceipt } from './lib/delivery-receipt.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';

const USAGE =
  'usage: node scripts/king-publication-receipt.mjs --ticket PEWORK-n --attempt N --candidate <sha> ' +
  '--rework-event N --replaces N --recorded-by <agent uuid> --path <repo path> [--path ...] [--repo PATH]\n';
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

const VALUE_FLAGS = ['ticket', 'attempt', 'candidate', 'rework-event', 'replaces', 'recorded-by', 'repo'];

export function parseArgs(argv) {
  const flags = { path: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]?.replace(/^--/, '');
    const value = argv[i + 1];
    if (!argv[i].startsWith('--') || value === undefined) return null;
    if (name === 'path') flags.path.push(value);
    else if (VALUE_FLAGS.includes(name) && flags[name] === undefined) flags[name] = value;
    else return null;
  }
  const valid =
    TICKET.test(flags.ticket ?? '') &&
    ATTEMPT.test(flags.attempt ?? '') &&
    SHA.test(flags.candidate ?? '') &&
    KING_ID.test(flags['rework-event'] ?? '') &&
    KING_ID.test(flags.replaces ?? '') &&
    UUID.test(flags['recorded-by'] ?? '') &&
    flags.path.length > 0 &&
    flags.path.every((path) => PATH.test(path));
  return valid ? flags : null;
}

/** The tree entry (mode, type, object) of exactly `path` at `sha`, or null when absent or unreadable. */
function entryAt(git, sha, path) {
  const result = git(['--literal-pathspecs', 'ls-tree', '--full-tree', sha, '--', path]);
  return result.status === 0 && result.stdout.endsWith(`\t${path}`) && !result.stdout.includes('\n')
    ? result.stdout
    : null;
}

/** `{ ok: true, statement }` or `{ ok: false, reason }`. */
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
  for (const path of flags.path) {
    const wanted = entryAt(git, flags.candidate, path);
    if (wanted === null) return { ok: false, reason: `the candidate has no such path: ${path}` };
    if (entryAt(git, origin.sha, path) !== wanted || entryAt(git, copy.sha, path) !== wanted)
      return { ok: false, reason: `changed, reverted or superseded on a published main: ${path}` };
  }
  const paths = [...new Set(flags.path)].map((path) => `'${path}'`).join(', ');
  return {
    ok: true,
    statement:
      `-- Replaces the earlier receipts of ${flags.ticket}: --path must list every path still published.\n` +
      'insert into public.publication_receipts\n' +
      '  (work_item_code, attempt, status, candidate_sha, origin_main_sha, mirror_main_sha, scope_paths, recorded_by,\n' +
      '   rework_event_id, replaces_receipt_id)\n' +
      `values ('${flags.ticket}', ${flags.attempt}, 'published', '${flags.candidate}', '${origin.sha}', ` +
      `'${copy.sha}',\n  array[${paths}], '${flags['recorded-by']}', ${flags['rework-event']}, ${flags.replaces});`,
  };
}

export function main(argv, { git, out = console.log, err = console.error } = {}) {
  const flags = parseArgs(argv);
  if (!flags) {
    err(USAGE);
    return 2;
  }
  const run = git ?? createGit({ cwd: flags.repo ? resolve(flags.repo) : process.cwd() });
  const result = publicationStatement(flags, { git: run });
  if (!result.ok) {
    err(`refused: ${result.reason}`);
    return 1;
  }
  out(result.statement);
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
