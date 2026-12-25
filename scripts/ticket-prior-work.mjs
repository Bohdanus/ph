#!/usr/bin/env node
/**
 * What already exists for a ticket, so that nobody implements it a second time.
 *
 *   node scripts/ticket-prior-work.mjs <PEWORK-n> [--ticket-file <path>]
 *
 * Read-only. The caller's repository is only queried (refs, worktrees, remote URLs). Fetching and
 * every history question run in a temporary bare repository that borrows the caller's objects
 * through `alternates` and is removed afterwards, so no ref, index, worktree or object of the
 * caller's is written. git is always given an argument array, never a shell string.
 *
 * It is advice, not a gate: the exit status is always 0. So anything that could not be looked at
 * is printed as "not visible" or "not checked", and "none" is printed only after a real look.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { isEntryPoint } from './lib/entrypoint.mjs';

const USAGE = 'usage: node scripts/ticket-prior-work.mjs <PEWORK-n> [--ticket-file <path>]';
const LIST_LIMIT = 30;
// These redirect git to another repository or object store, so none may reach a child.
const LOCATION_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
];

/** Commit ids, authors and errors are other people's text going to a terminal. */
const printable = (text) =>
  String(text)
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/(:\/\/)[^/\s@]+@/g, '$1***@');
const short = (oid) => oid.slice(0, 9);
const lines = (text) => text.split('\n').filter(Boolean);

function runner(cwd, env, prefix = []) {
  return (args, { input, timeout = 60_000 } = {}) => {
    const r = spawnSync('git', [...prefix, ...args], {
      cwd,
      env,
      input,
      timeout,
      encoding: 'utf8',
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    const ok = !r.error && r.status === 0;
    const stderr = lines(r.stderr ?? '');
    const reason = ok
      ? ''
      : r.error?.code === 'ETIMEDOUT'
        ? 'timed out'
        : printable(
            stderr.find((l) => /^(fatal|error|ssh):/i.test(l)) ?? stderr[0] ?? r.error?.message ?? 'git failed'
          );
    return { ok, status: r.status, out: r.stdout ?? '', reason };
  };
}

/** `code` anywhere in a name or message, never as a prefix of a longer number. */
const codeSource = (n) => `(^|[^A-Za-z0-9])pework[-_]?${n}([^0-9]|$)`;

export function commitIds(text) {
  const withoutUuids = text.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, ' ');
  const found = withoutUuids.match(/(?<![0-9A-Za-z_])(?:[0-9a-f]{40}|[0-9a-f]{8,12})(?![0-9A-Za-z_])/gi) ?? [];
  return [...new Set(found.map((id) => id.toLowerCase()))];
}

// Branch names carry dates such as -20261222; listed only if they happen to name a real commit.
const looksLikeDate = (id) => /^20\d\d(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(\d{4})?$/.test(id);

function parseWorktrees(output) {
  return output
    .split('\0\0')
    .filter(Boolean)
    .map((record) => {
      const fields = record.split('\0');
      const value = (key) => fields.find((f) => f.startsWith(key + ' '))?.slice(key.length + 1) ?? null;
      return { path: value('worktree'), head: value('HEAD'), ref: value('branch') };
    });
}

/** How much of `tip` is missing from `base`, comparing patches rather than commit ids. */
function compare(git, base, tip, localMain) {
  if (!base) return 'not checked: main is not visible';
  // Landed on the local main but not yet published is not the same as never landed.
  const landedHere = localMain && git(['merge-base', '--is-ancestor', tip, localMain]).status === 0;
  const cherry = git(['cherry', base, tip]);
  const merges = git(['rev-list', '--count', '--merges', `${base}..${tip}`]);
  if (!cherry.ok || !merges.ok) return `not checked: ${cherry.reason || merges.reason}`;
  const rows = lines(cherry.out);
  const missing = rows.filter((l) => l.startsWith('+')).length;
  const skipped = Number(merges.out) ? `; ${Number(merges.out)} merge commit(s) not compared` : '';
  if (missing) {
    const here = landedHere ? '; all are on the local main here, not yet published' : '';
    return `NOT on main: ${missing} of ${rows.length} commit(s) missing by patch identity${skipped}${here}`;
  }
  if (rows.length) return `on main by patch identity: all ${rows.length} commit(s), 0 missing${skipped}`;
  return `on main: 0 commits missing${skipped}`;
}

function describe(git, oid) {
  const r = git(['log', '-1', '--format=%H%x00%cI%x00%an%x00%s', '--end-of-options', oid]);
  if (!r.ok) return `tip ${short(oid)}  author and date not visible`;
  const [id, date, author, subject] = r.out.trim().split('\0');
  return `${short(id)}  ${date.slice(0, 10)}  ${printable(author)}  ${printable(subject ?? '')}`;
}

function remotesOf(caller, root) {
  const listed = caller(['remote']);
  if (!listed.ok) return null;
  const byUrl = new Map();
  const names = lines(listed.out).sort((a, b) => (b === 'origin') - (a === 'origin') || a.localeCompare(b));
  for (const name of names) {
    const got = caller(['remote', 'get-url', '--', name]);
    let url = got.ok ? got.out.replace(/\r?\n$/, '') : '';
    // A relative path is relative to the caller's repository, not to the temporary one.
    if (url && !/^[^/\\]+:/.test(url) && !isAbsolute(url)) url = resolve(root, url);
    const key = url || `unreadable:${name}`;
    if (byUrl.has(key)) byUrl.get(key).names.push(name);
    else byUrl.set(key, { names: [name], url, reason: got.reason });
  }
  return [...byUrl.values()];
}

/** Lists each remote's matching heads and main, fetching them into the temporary repository. */
function readRemote(git, remote, index, branchName) {
  const state = { ...remote, visible: false, fetched: false, branches: [], main: null };
  if (!remote.url) return state;
  const listed = git(['ls-remote', '--heads', '--end-of-options', remote.url], { timeout: 30_000 });
  if (!listed.ok) return { ...state, reason: listed.reason };
  state.visible = true;
  const heads = lines(listed.out)
    .map((l) => l.split('\t'))
    .map(([oid, ref]) => ({ oid, ref, name: ref.slice('refs/heads/'.length) }));
  state.heads = heads;
  state.branches = heads.filter((h) => branchName.test(h.name));
  const wanted = [...state.branches, ...heads.filter((h) => h.name === 'main')];
  if (!wanted.length) return state;
  const specs = wanted.map((h) => `+${h.ref}:refs/prior/${index}/${h.name}`);
  const fetched = git(
    [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--end-of-options',
      remote.url,
      ...specs,
    ],
    { timeout: 180_000 }
  );
  if (!fetched.ok) return { ...state, reason: fetched.reason };
  state.fetched = true;
  const tipOf = (name) => git(['rev-parse', '--verify', `refs/prior/${index}/${name}^{commit}`]).out.trim() || null;
  state.branches = state.branches.map((b) => ({ ...b, oid: tipOf(b.name) ?? b.oid }));
  state.main = wanted.some((h) => h.name === 'main') ? tipOf('main') : null;
  return state;
}

function report({ git, caller, root, number, ticketText, remotes, localRefs, worktrees }) {
  const code = `PEWORK-${number}`;
  const out = [];
  const namesCode = new RegExp(codeSource(number), 'i');
  const branchName = new RegExp(`^task/pework-${number}(-|$)`, 'i');
  const grep = ['-E', '-i', `--grep=${codeSource(number)}`];
  const gaps = [];
  let found = 0;

  const states = (remotes ?? []).map((remote, i) => readRemote(git, remote, i, branchName));
  if (!remotes) gaps.push('remotes could not be listed');
  else if (!remotes.length) gaps.push('no remote is configured');
  const primary = states.find((s) => s.main);
  let base = primary?.main ?? null;
  let baseLabel = primary ? `${primary.names[0]}/main ${short(primary.main)} (fetched now)` : '';
  if (!base) {
    const local = ['refs/remotes/origin/main', 'refs/heads/main'].find((ref) => localRefs.has(ref));
    if (local) {
      base = localRefs.get(local);
      baseLabel = `local ${local} ${short(base)} (MAY BE STALE: no remote main was visible)`;
    }
    gaps.push('remote main was not visible');
  }
  const localMain = localRefs.get('refs/heads/main') ?? null;
  const status = (tip) => compare(git, base, tip, localMain);
  out.push(`Prior work for ${code}`, `Main compared against: ${baseLabel || 'not visible'}`, '');

  out.push(`1. Remote branches task/pework-${number}[-*]`);
  if (!states.length) out.push('  not visible');
  for (const state of states) {
    const label = state.names.map(printable).join(', ');
    if (!state.visible) {
      out.push(`  ${label}: not visible (${state.reason || 'no URL'}). Its branches are UNKNOWN.`);
      gaps.push(`${label} not visible`);
      continue;
    }
    if (state.branches.length && !state.fetched) gaps.push(`${label} branch details not visible`);
    if (!state.branches.length) out.push(`  ${label}: no matching branch`);
    for (const branch of state.branches) {
      found += 1;
      out.push(`  ${label}: ${printable(branch.name)}`);
      if (state.fetched) {
        out.push(`    tip ${describe(git, branch.oid)}`, `    ${status(branch.oid)}`);
      } else {
        out.push(`    tip ${short(branch.oid)}  author, date and main status not visible (${state.reason})`);
      }
    }
  }

  out.push('', `2. Commits on main naming ${code}`);
  const onMain = base ? git(['log', ...grep, `-n${LIST_LIMIT + 1}`, '--format=%H', base]) : null;
  if (!onMain?.ok) {
    out.push(`  not checked: ${onMain?.reason || 'main is not visible'}`);
    gaps.push('commits on main not checked');
  } else {
    const ids = lines(onMain.out);
    found += ids.length;
    if (!ids.length) out.push('  none');
    for (const id of ids.slice(0, LIST_LIMIT)) out.push(`  ${describe(git, id)}`);
    if (ids.length > LIST_LIMIT) out.push(`  ... more than ${LIST_LIMIT}; only the newest are listed`);
  }

  out.push('', '3. This clone: local branches and worktrees (may never have been pushed)');
  const held = new Map((worktrees ?? []).filter((w) => w.ref).map((w) => [w.ref, w.path]));
  const local = [...localRefs].filter(([ref]) => ref.startsWith('refs/heads/'));
  const matched = local.filter(([ref]) => namesCode.test(ref.slice('refs/heads/'.length)));
  for (const [ref, oid] of matched) {
    const own = held.get(ref) === root;
    // The worktree this is run from is not prior work until it has a commit of its own.
    const empty = own && [base, localMain].some((m) => m && git(['merge-base', '--is-ancestor', oid, m]).status === 0);
    if (!empty) found += 1;
    const where = held.has(ref) ? `  [${own ? 'THIS worktree' : 'worktree'} ${printable(held.get(ref))}]` : '';
    out.push(`  branch ${printable(ref.slice('refs/heads/'.length))}${where}`);
    out.push(`    tip ${describe(git, oid)}`, `    ${status(oid)}`);
  }
  if (!matched.length) out.push(`  no local branch name contains ${code}`);
  const namedTrees = (worktrees ?? []).filter(
    (w) => w.path !== root && namesCode.test(basename(w.path ?? '')) && !matched.some(([ref]) => ref === w.ref)
  );
  for (const tree of namedTrees) {
    found += 1;
    const on = tree.ref ? tree.ref.replace('refs/heads/', 'branch ') : 'detached';
    out.push(`  worktree ${printable(tree.path)} (${printable(on)})`);
    if (tree.head && !/^0+$/.test(tree.head)) out.push(`    ${status(tree.head)}`);
  }
  if (!worktrees) {
    out.push('  worktrees: not checked');
    gaps.push('worktrees not checked');
  }

  out.push('', `  Commits here, not on main, whose message names ${code} (any branch or worktree):`);
  const tips = [...new Set([...local.map(([, oid]) => oid), ...(worktrees ?? []).map((w) => w.head)])].filter(
    (oid) => oid && !/^0+$/.test(oid)
  );
  const unlanded =
    base && tips.length
      ? git(['log', ...grep, `-n${LIST_LIMIT + 1}`, '--format=%H', '--stdin'], {
          input: [...tips, `^${base}`].join('\n') + '\n',
        })
      : null;
  if (!base || (unlanded && !unlanded.ok)) {
    out.push(`    not checked: ${unlanded?.reason || 'main is not visible'}`);
    gaps.push('local commits not checked');
  } else {
    const ids = unlanded ? lines(unlanded.out) : [];
    found += ids.length;
    if (!ids.length) out.push('    none');
    for (const id of ids.slice(0, LIST_LIMIT)) {
      out.push(`    ${describe(git, id)}`, `      ${holders(caller, id)}`);
    }
    if (ids.length > LIST_LIMIT) out.push(`    ... more than ${LIST_LIMIT}; only the newest are listed`);
  }
  out.push('  Uncommitted changes in worktrees are not inspected.');

  out.push('', '4. Commit ids written in the ticket text');
  if (ticketText.error) {
    out.push(`  not checked: ${ticketText.error}`);
    gaps.push('ticket file not read');
  } else if (ticketText.value === null) {
    out.push('  not checked: no --ticket-file given');
  } else {
    let listed = 0;
    for (const id of commitIds(ticketText.value)) {
      const [oid, type] = git(['cat-file', '--batch-check'], { input: `${id}^{commit}\n` })
        .out.trim()
        .split(' ');
      if (type !== 'commit' && looksLikeDate(id)) continue;
      listed += 1;
      if (type === 'ambiguous') out.push(`  ${id}: ambiguous short id; write more digits`);
      else if (type !== 'commit') {
        const tips = states.flatMap((s) =>
          (s.heads ?? []).filter((h) => h.oid.startsWith(id)).map((h) => `${s.names[0]}/${printable(h.name)}`)
        );
        const hint = tips.length ? `; it is the tip of ${tips.join(', ')}, not fetched` : '';
        const also = states.some((s) => !s.visible) ? '; some remotes were not visible' : '';
        out.push(`  ${id}: NOT reachable from this host (not in this clone or on a fetched branch${hint}${also})`);
      } else out.push(`  ${id}: reachable, ${placement(git, caller, base, oid, states)}`);
    }
    if (!listed) out.push('  no commit id found in the text');
  }

  const incomplete = gaps.length ? ` INCOMPLETE (${[...new Set(gaps)].join('; ')}): absence is not proof.` : '';
  out.push(
    '',
    (found
      ? `RESULT: prior work found for ${code}. Read it before starting.`
      : `RESULT: no prior work seen for ${code}.`) + incomplete
  );
  return out.join('\n');
}

function holders(caller, oid) {
  const r = caller(['for-each-ref', `--contains=${oid}`, '--format=%(refname:short)', 'refs/heads', 'refs/remotes']);
  if (!r.ok) return 'on no branch of this clone that could be read';
  const names = lines(r.out).map(printable);
  if (!names.length) return 'on no local or remote-tracking branch';
  const more = names.length > 4 ? ` and ${names.length - 4} more` : '';
  return `on ${names.slice(0, 4).join(', ')}${more}`;
}

function placement(git, caller, base, oid, states) {
  if (base && git(['merge-base', '--is-ancestor', oid, base]).status === 0) return 'on main';
  const patch = base ? git(['cherry', base, oid, `${oid}^`]) : null;
  const landed = patch?.ok && patch.out.startsWith('-') ? 'patch already on main, ' : 'not on main, ';
  if (caller(['cat-file', '-e', `${oid}^{commit}`]).ok) return landed + holders(caller, oid);
  const remote = states
    .flatMap((s, i) => (s.fetched ? [{ s, i }] : []))
    .flatMap(({ s, i }) =>
      s.branches
        .filter((b) => git(['merge-base', '--is-ancestor', oid, `refs/prior/${i}/${b.name}`]).status === 0)
        .map((b) => `${s.names[0]}/${printable(b.name)}`)
    );
  return `${landed}only on a remote${remote.length ? `: ${remote.join(', ')}` : ''}`;
}

function parseArgs(argv) {
  const rest = [...argv];
  let ticketFile = null;
  const at = rest.indexOf('--ticket-file');
  if (at >= 0) {
    ticketFile = rest[at + 1];
    if (!ticketFile) throw new Error('--ticket-file needs a path');
    rest.splice(at, 2);
  }
  const match = rest.length === 1 ? /^PEWORK-([1-9]\d{0,8})$/i.exec(rest[0]) : null;
  if (!match) throw new Error('expected exactly one ticket code of the form PEWORK-<n>');
  return { number: match[1], ticketFile };
}

export function inspect({ cwd, number, ticketFile, environment = process.env }) {
  const env = { ...environment, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const name of LOCATION_VARS) delete env[name];
  const caller = runner(cwd, env);
  const common = caller(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) throw new Error(`not a readable git repository (${common.reason})`);
  const top = caller(['rev-parse', '--show-toplevel']);
  const root = top.ok ? top.out.trim() : cwd;
  const refs = caller(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes/origin/main']);
  if (!refs.ok) throw new Error(`local branches could not be read (${refs.reason})`);
  const localRefs = new Map(lines(refs.out).map((l) => l.split(' ')));
  const trees = caller(['worktree', 'list', '--porcelain', '-z']);
  const ticketText = { value: null, error: null };
  if (ticketFile) {
    try {
      ticketText.value = readFileSync(resolve(cwd, ticketFile), 'utf8');
    } catch (err) {
      ticketText.error = `could not read the ticket file (${err.code ?? 'error'})`;
    }
  }
  const configuredSsh = caller(['config', '--get', 'core.sshCommand']);
  const ssh = configuredSsh.ok ? configuredSsh.out.trim() : 'ssh -o BatchMode=yes -o ConnectTimeout=15';

  const temp = mkdtempSync(join(tmpdir(), 'ticket-prior-work-'));
  try {
    const init = runner(temp, env)(['init', '--bare', '--quiet', '--template=', temp]);
    if (!init.ok) throw new Error(`could not create the temporary repository (${init.reason})`);
    writeFileSync(join(temp, 'objects', 'info', 'alternates'), join(common.out.trim(), 'objects') + '\n');
    const settings = [
      `core.hooksPath=${devNull}`,
      `core.sshCommand=${ssh}`,
      'gc.auto=0',
      'maintenance.auto=false',
      'fetch.writeCommitGraph=false',
      // Keep what arrives as a pack: unpacking would touch the timestamps of borrowed objects.
      'fetch.unpackLimit=1',
      'http.lowSpeedLimit=1',
      'http.lowSpeedTime=20',
    ];
    const git = runner(temp, env, [`--git-dir=${temp}`, ...settings.flatMap((s) => ['-c', s])]);
    return report({
      git,
      caller,
      root,
      number,
      ticketText,
      remotes: remotesOf(caller, root),
      localRefs,
      worktrees: trees.ok ? parseWorktrees(trees.out) : null,
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function main(argv, { cwd = process.cwd(), write = (text) => process.stdout.write(text) } = {}) {
  try {
    write(inspect({ cwd, ...parseArgs(argv) }) + '\n');
  } catch (err) {
    write(`NOT CHECKED: ${printable(err.message)}. This says nothing about prior work.\n${USAGE}\n`);
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
