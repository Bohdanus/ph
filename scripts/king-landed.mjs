#!/usr/bin/env node
/**
 * PEWORK-1533: is a ticket's work already on the refs this clone knows? The live picker tells agents to run this.
 *
 *   npm run king:landed -- PEWORK-123
 *
 * Read-only and offline: `git remote -v`, `rev-parse`, `for-each-ref` and `log`; no fetch, and no ref, card or claim is
 * changed. Remote refs are therefore only as fresh as the last fetch. Commits and branch names are matched by the
 * reconcile report's parser (a commit's subject or its `Ticket:` / `Work-Item:` trailer).
 *
 *   contained  an unreverted commit naming the ticket is on canonical main, mirror main or local main. A main that
 *              another main already contains is behind it, and what it says is left out of the result.
 *   possible   not contained, but a commit naming it is on another ref, a branch named for it has commits on no main,
 *              or the commit on a main was reverted.
 *   none       all searched refs lack positively attributed work. Ambiguous mentions may still be listed.
 *   unknown    a main ref is missing, the clone is shallow or git failed, or a revert of the work was itself
 *              reverted. Never read as none.
 *
 * Exit status: 0 for contained, possible and none; 2 usage; 3 unknown.
 */
import { spawnSync } from 'node:child_process';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { cardCommitsOf, namesCodePositively } from './lib/reconcile-report.mjs';

const USAGE = 'usage: npm run king:landed -- PEWORK-<n>\n';
const CODE = /^PEWORK-[1-9]\d{0,15}$/i;
const CANONICAL_URL = /[/:]drguz69\/lightshopy\.com(\.git)?\/?$/i;
const MIRROR_URL = /[/:]Bohdanus\/ph(\.git)?\/?$/i;

const NEXT = {
  contained: (code, published) =>
    `Stop: ${published ? 'this looks already delivered' : 'this is written but not seen on canonical main'}, so do not implement it again; hand it off through the fenced (owner, state, attempt) transition in docs/SUPABASE-WORKFLOW.md.`,
  possible: (code) =>
    `Next: not shown as delivered. Read that work before writing your own: node scripts/ticket-prior-work.mjs ${code}`,
  none: (code) =>
    `Next: check the full ${code} card for exact candidate or delivery receipts before editing. Remote refs are as of the last fetch.`,
  unknown: () => 'Next: cannot tell whether it was done. Do not read this as not done.',
};

function gitIn(cwd) {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
  };
  return (args) => {
    const result = spawnSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: result.status ?? 128, stdout: result.stdout ?? '' };
  };
}

/** The canonical and mirror remote names in `git remote -v` output: by URL first, then by the conventional name. */
export function mainRemotes(listing) {
  const remotes = [...String(listing).matchAll(/^(\S+)\t(.+?) \(fetch\)/gm)].map(([, name, url]) => ({ name, url }));
  const pick = (own, other, name) => {
    const byUrl = remotes.filter((r) => own.test(r.url));
    const found =
      byUrl.find((r) => r.name === name) ?? byUrl[0] ?? remotes.find((r) => r.name === name && !other.test(r.url));
    return found?.name ?? null;
  };
  return {
    canonical: pick(CANONICAL_URL, MIRROR_URL, 'origin'),
    mirror: pick(MIRROR_URL, CANONICAL_URL, 'mirror'),
  };
}

const unknown = (note) => ({ status: 'unknown', note, commits: [] });

function search(code, git, revs) {
  const { error, commits, mentions, capped, truncated } = cardCommitsOf(code, git, revs);
  if (error) return unknown(error);
  const matches = { commits, mentions, capped, truncated };
  if (commits.some((c) => !c.revertedBy && !c.contested)) return { status: 'contained', ...matches };
  if (commits.some((c) => c.contested))
    return {
      ...unknown('a revert of it was itself reverted'),
      ...matches,
      contested: true,
    };
  if (commits.length > 0) return { status: 'possible', note: 'reverted', ...matches };
  // Only the newest matches are read, so a search cut off among passing mentions proves nothing.
  if (truncated)
    return {
      ...unknown('too many passing mentions to search them all'),
      ...matches,
    };
  return { status: 'none', ...matches };
}

/** Everything on no main: commits naming the code, and branches named for it that have commits of their own. */
function searchElsewhere(code, git, exclude) {
  // --all also reads the HEAD of every worktree, detached ones included. A stash is not anybody's candidate.
  const found = search(code, git, ['--exclude=refs/stash', '--all', ...exclude]);
  const listed = git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  if (listed.status !== 0) return unknown('branches could not be listed');
  const branches = [];
  for (const ref of listed.stdout.split('\n').filter((name) => namesCodePositively(name, code))) {
    const own = git(['log', '-1', '--format=%H', ref, ...exclude]);
    if (own.status !== 0) return unknown('a branch named for it could not be read');
    if (own.stdout.trim()) branches.push(ref.replace(/^refs\/(heads|remotes)\//, ''));
  }
  if (found.status !== 'contained' && branches.length === 0) return found;
  return { ...found, status: 'possible', branches };
}

function classify(code, git) {
  const probe = git(['rev-parse', '--is-shallow-repository']);
  const unreadable =
    probe.status !== 0 ? 'git failed here' : probe.stdout.trim() !== 'false' ? 'shallow clone' : undefined;
  const listed = git(['remote', '-v']);
  const { canonical, mirror } = mainRemotes(listed.status === 0 ? listed.stdout : '');
  const mains = [
    ['canonical', canonical && `${canonical}/main`, canonical && `refs/remotes/${canonical}/main`],
    ['mirror', mirror && `${mirror}/main`, mirror && `refs/remotes/${mirror}/main`],
    ['local', 'main', 'refs/heads/main'],
  ].map(([role, name, ref]) => {
    if (!ref) return { role, name: '(no remote)', ...unknown('no such remote') };
    const tip = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (tip.status !== 0) return { role, name, ...unknown(unreadable ?? 'ref not found') };
    return {
      role,
      name,
      ref,
      tip: tip.stdout.trim(),
      ...(unreadable ? unknown(unreadable) : search(code, git, ref)),
    };
  });
  const exclude = mains.filter((m) => m.ref).map((m) => `^${m.ref}`);
  const others = unreadable ? unknown(unreadable) : searchElsewhere(code, git, exclude);
  for (const main of mains) {
    main.behind = mains.some(
      (other) =>
        main.tip &&
        other.tip &&
        other.tip !== main.tip &&
        git(['merge-base', '--is-ancestor', main.tip, other.tip]).status === 0
    );
  }
  return {
    code,
    result: overall(
      mains.filter((m) => !m.behind),
      others
    ),
    mains,
    others,
  };
}

function overall(mains, others) {
  const statuses = [...mains, others].map((s) => s.status);
  // Mains that have diverged can disagree: delivered on one and undone on the other is not delivered.
  const contested = mains.some((m) => m.contested);
  if (statuses.includes('contained')) {
    return contested || mains.some((m) => m.note === 'reverted') ? 'possible' : 'contained';
  }
  if (contested) return 'unknown';
  return ['possible', 'unknown'].find((status) => statuses.includes(status)) ?? 'none';
}

/** Commit subjects are other people's text going to a terminal. */
const printable = (text) =>
  String(text)
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .slice(0, 100);

function format({ code, result, mains, others }) {
  const row = (title, { status, note }) => `  ${title}: ${status}${note ? ` (${note})` : ''}`;
  const out = [`${code}: ${result}`];
  for (const main of mains) {
    const behind = main.behind ? ' [behind another main: not counted]' : '';
    out.push(`${row(`${main.role} ${main.name}${main.tip ? ` @${main.tip.slice(0, 9)}` : ''}`, main)}${behind}`);
  }
  out.push(row('other refs', others));
  const branches = others.branches ?? [];
  for (const name of branches.slice(0, 5)) out.push(`    branch ${printable(name)}`);
  if (branches.length > 5) out.push(`    and ${branches.length - 5} more branch(es)`);
  const commits = new Map();
  for (const commit of [...mains, others].flatMap((s) => s.commits)) {
    commits.set(commit.sha, { ...commits.get(commit.sha), ...commit });
  }
  for (const { sha, subject, via, revertedBy, contested } of commits.values()) {
    const undone = revertedBy
      ? `, reverted by ${revertedBy.sha.slice(0, 9)}`
      : contested
        ? ', reverted and the revert reverted'
        : '';
    out.push(`    ${sha.slice(0, 9)} [${via}${undone}] ${printable(subject)}`);
  }
  const leads = new Map();
  for (const source of [...mains, { ...others, name: 'other refs' }]) {
    for (const { sha, subject } of source.mentions ?? []) {
      if (commits.has(sha)) continue;
      if (!leads.has(sha)) leads.set(sha, { subject, refs: [] });
      leads.get(sha).refs.push(source.name);
    }
  }
  if (leads.size > 0) {
    out.push('  Ambiguous mentions (check King evidence for attribution):');
    for (const [sha, { subject, refs }] of [...leads].slice(0, 5)) {
      out.push(`    ${sha} [${refs.map(printable).join(', ')}] ${printable(subject)}`);
    }
    if (leads.size > 5 || [...mains, others].some((source) => source.capped || source.truncated)) {
      out.push('    More search matches may exist.');
    }
  }
  out.push(NEXT[result](code, mains[0].status === 'contained'));
  return `${out.join('\n')}\n`;
}

function run(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}
) {
  if (argv.length !== 1 || !CODE.test(argv[0])) {
    stderr.write(USAGE);
    return 2;
  }
  const report = classify(argv[0].toUpperCase(), gitIn(cwd));
  stdout.write(format(report));
  return report.result === 'unknown' ? 3 : 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = run();
