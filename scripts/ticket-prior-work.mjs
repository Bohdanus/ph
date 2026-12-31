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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

function runner(cwd, env, prefix = [], spawn = spawnSync) {
  return (args, { input, timeout = 60_000 } = {}) => {
    const r = spawn('git', [...prefix, ...args], {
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
    return { ok, status: r.status, out: r.stdout ?? '', stderr: r.stderr ?? '', reason, error: r.error ?? null };
  };
}

/** The code in a name or message as PEWORK-n, PE-WORK-n or PEn, never as a prefix of a longer number. */
const codeSource = (n) => `(^|[^A-Za-z0-9])pe[-_]?(work[-_]?)?${n}([^0-9]|$)`;

export function commitIds(text) {
  const withoutUuids = text.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, ' ');
  const found = withoutUuids.match(/(?<![0-9A-Za-z_])[0-9a-f]{7,40}(?![0-9A-Za-z_])/gi) ?? [];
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

/** Git uses exit 1 for a checked negative; other outcomes mean the ancestry question is unknown. */
function isAncestor(git, older, newer) {
  const result = git(['merge-base', '--is-ancestor', older, newer]);
  if (result.ok) return { value: true };
  if (result.status === 1 && !result.error && !result.stderr.trim()) return { value: false };
  return { value: null, reason: result.reason || 'git merge-base failed' };
}

/** How much of `tip` matches `base`, comparing patches rather than commit ids. */
function compare(git, base, tip, localMain) {
  if (!base) return 'not checked: published main is not visible';
  const onPublished = isAncestor(git, tip, base);
  if (onPublished.value === null) return `not checked: published-main ancestry (${onPublished.reason})`;
  if (onPublished.value) return 'on main: exact history is contained';
  // Landed on the local main but not yet published is not the same as never landed.
  const onLocal = localMain ? isAncestor(git, tip, localMain) : null;
  if (onLocal?.value === null) return `not checked: local-main ancestry (${onLocal.reason})`;
  if (onLocal?.value) return 'on local main, not published yet';
  const cherry = git(['cherry', base, tip]);
  const merges = git(['rev-list', '--count', '--merges', `${base}..${tip}`]);
  if (!cherry.ok || !merges.ok) return `not checked: ${cherry.reason || merges.reason}`;
  const rows = lines(cherry.out);
  const missing = rows.filter((l) => l.startsWith('+')).length;
  const skipped = Number(merges.out) ? `; ${Number(merges.out)} merge commit(s) not compared` : '';
  if (!rows.length || rows.some((row) => !/^[+-] [0-9a-f]{40,64}$/i.test(row))) {
    return 'not checked: patch comparison returned no usable commit rows';
  }
  if (missing) {
    return `no matching patch identity on main: ${missing} of ${rows.length} commit(s)${skipped}; an equivalent squashed or rebased change is not ruled out`;
  }
  if (skipped) {
    return `not checked: ${Number(merges.out)} merge commit(s) were not compared; the other ${rows.length} match main by patch identity`;
  }
  return `on main by patch identity: all ${rows.length} commit(s)`;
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

function listHeads(git, url, index) {
  const listed = git(['ls-remote', '--heads', '--end-of-options', url], { timeout: 30_000 });
  if (!listed.ok) return { ok: false, reason: listed.reason };
  const heads = lines(listed.out).map((line, i) => {
    const [oid, ref] = line.split('\t');
    return { oid, ref, name: ref.slice('refs/heads/'.length), local: `refs/prior/${index}/${i}` };
  });
  return { ok: true, heads };
}

function fetchHeads(git, url, heads) {
  return git(
    [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--stdin',
      '--end-of-options',
      url,
    ],
    { input: heads.map((h) => `+${h.ref}:${h.local}\n`).join(''), timeout: 180_000 }
  );
}

const refNames = (heads) => heads.map((h) => h.ref).join('\n');

/**
 * Lists every head of a remote and fetches them all into the temporary repository: work for a
 * ticket can sit under any branch name. Each goes to a numbered ref, because names differing only
 * by case would share one file on a case-insensitive disk.
 */
function readRemote(git, remote, index) {
  const state = { ...remote, visible: false, fetched: false, heads: [], main: null };
  if (!remote.url) return state;
  const listed = listHeads(git, remote.url, index);
  if (!listed.ok) return { ...state, reason: listed.reason };
  state.visible = true;
  state.heads = listed.heads;
  if (!state.heads.length) return state;
  let fetched = fetchHeads(git, remote.url, state.heads);
  if (!fetched.ok) {
    // One branch deleted since the listing fails the whole fetch: list again, and retry once.
    const again = listHeads(git, remote.url, index);
    if (again.ok && again.heads.length && refNames(again.heads) !== refNames(state.heads)) {
      state.heads = again.heads;
      fetched = fetchHeads(git, remote.url, state.heads);
    }
  }
  if (!fetched.ok) return { ...state, reason: fetched.reason };
  // A branch may have moved since it was listed; report what actually arrived.
  const got = git(['for-each-ref', '--format=%(refname) %(objectname)', `refs/prior/${index}`]);
  if (!got.ok) return { ...state, reason: got.reason };
  const tips = new Map(lines(got.out).map((l) => l.split(' ')));
  state.fetched = true;
  state.heads = state.heads.map((h) => ({ ...h, oid: tips.get(h.local) ?? h.oid }));
  state.main = state.heads.find((h) => h.name === 'main')?.oid ?? null;
  return state;
}

/** Remote-tracking branches naming the code that the server listing above does not already show. */
function staleTracking(localRefs, states, namesCode) {
  return [...localRefs].flatMap(([ref, oid]) => {
    if (!ref.startsWith('refs/remotes/') || ref.endsWith('/HEAD')) return [];
    const short = ref.slice('refs/remotes/'.length);
    if (!namesCode.test(short)) return [];
    const owns = (name) => short.startsWith(`${name}/`);
    const state = states.find((s) => s.names.some(owns));
    if (!state) return [{ short, oid, note: 'no such remote is configured' }];
    if (!state.visible) return [{ short, oid, note: 'server not visible' }];
    const remoteName = state.names.find(owns);
    const head = state.heads.find((h) => h.name === short.slice(remoteName.length + 1));
    if (!head) return [{ short, oid, note: 'no longer on the server' }];
    return head.oid === oid ? [] : [{ short, oid, note: 'the server now has a different tip' }];
  });
}

function report({ git, caller, root, number, ticketText, remotes, localRefs, worktrees }) {
  const code = `PEWORK-${number}`;
  const out = [];
  const namesCode = new RegExp(codeSource(number), 'i');
  const grep = ['-E', '-i', `--grep=${codeSource(number)}`];
  const gaps = [];
  let found = 0;
  // Named by the ticket and already on main: often only the commit it was written against.
  let namedOnMain = 0;
  // Bare numbers taken for counts or run ids: some commit ids are all digits, so say which were passed over.
  const passedOver = [];

  const states = (remotes ?? []).map((remote, i) => readRemote(git, remote, i));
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
  const status = (tip) => {
    const text = compare(git, base, tip, localMain);
    if (text.startsWith('not checked')) gaps.push('patch status not checked');
    return text;
  };
  out.push(`Prior work for ${code}`, `Main compared against: ${baseLabel || 'not visible'}`, '');

  out.push(`1. Remote branches naming ${code}`);
  if (!states.length) out.push('  not visible');
  for (const state of states) {
    const label = state.names.map(printable).join(', ');
    if (!state.visible) {
      out.push(`  ${label}: not visible (${state.reason || 'no URL'}). Its branches are UNKNOWN.`);
      gaps.push(`${label} not visible`);
      continue;
    }
    if (state.heads.length && !state.fetched) gaps.push(`${label} commits not fetched`);
    const branches = state.heads.filter((h) => namesCode.test(h.name));
    if (!branches.length) out.push(`  ${label}: no matching branch`);
    for (const branch of branches) {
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
  for (const { short, oid, note } of staleTracking(localRefs, states, namesCode)) {
    found += 1;
    out.push(`  tracking ${printable(short)} (${note})`, `    tip ${describe(git, oid)}`, `    ${status(oid)}`);
  }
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

  out.push('', `  Commits not on main whose message names ${code} (server, tracking, local or worktree):`);
  const tips = [
    ...new Set([
      ...states.flatMap((s) => (s.fetched ? s.heads.map((h) => h.oid) : [])),
      ...localRefs.values(),
      ...(worktrees ?? []).map((w) => w.head),
    ]),
  ].filter((oid) => oid && !/^0+$/.test(oid));
  const unlanded =
    base && tips.length
      ? git(['log', ...grep, `-n${LIST_LIMIT + 1}`, '--format=%H', '--stdin'], {
          input: [...tips, `^${base}`].join('\n') + '\n',
        })
      : null;
  if (!base || (unlanded && !unlanded.ok)) {
    out.push(`    not checked: ${unlanded?.reason || 'main is not visible'}`);
    gaps.push('unlanded commits not checked');
  } else {
    const ids = unlanded ? lines(unlanded.out) : [];
    found += ids.length;
    if (!ids.length) out.push(allFetched(states) ? '    none' : '    none among those visible');
    for (const id of ids.slice(0, LIST_LIMIT)) {
      const location = holders(git, caller, id, states);
      out.push(`    ${describe(git, id)}`, `      ${location.text}`);
      if (location.incomplete) gaps.push(location.incomplete);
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
      const checked = git(['cat-file', '--batch-check'], { input: `${id}\n` });
      if (!checked.ok) {
        listed += 1;
        out.push(`  ${id}: not checked: cat-file failed (${checked.reason || 'git failed'})`);
        gaps.push('ticket commit lookup failed');
        continue;
      }
      const resultLines = lines(checked.out);
      const match =
        resultLines.length === 1
          ? /^([^\s]+) (commit|missing|ambiguous|tree|blob|tag)(?:\s|$)/i.exec(resultLines[0])
          : null;
      const type = match?.[2]?.toLowerCase();
      const echoed = match?.[1]?.toLowerCase();
      const resolvedOid = ['commit', 'tree', 'blob', 'tag'].includes(type);
      const validOid = /^[0-9a-f]{40,64}$/i.test(echoed ?? '') && echoed.startsWith(id.toLowerCase());
      const validMissingName = echoed === id.toLowerCase();
      if (!match || (resolvedOid ? !validOid : !validMissingName)) {
        listed += 1;
        out.push(`  ${id}: not checked: malformed cat-file response`);
        gaps.push('ticket commit lookup malformed');
        continue;
      }
      if (type !== 'commit' && looksLikeDate(id)) continue;
      // At the less usual lengths a bare number or word that names nothing is taken for what it looks like.
      const usualLength = (id.length >= 8 && id.length <= 12) || id.length === 40;
      if (type === 'missing' && !usualLength && /^([0-9]+|[a-f]+)$/i.test(id)) {
        if (/^[0-9]+$/.test(id)) passedOver.push(id);
        continue;
      }
      listed += 1;
      if (type === 'ambiguous') {
        out.push(`  ${id}: ambiguous short id; write more digits`);
        gaps.push('ticket commit id ambiguous');
      } else if (type === 'missing') {
        out.push(`  ${id}: not present in the scanned clone or fetched branches`);
        gaps.push('explicit ticket commit not visible');
      } else if (type !== 'commit') {
        out.push(`  ${id}: not a commit object (${type})`);
        // A blob or tree cannot be a commit; a tag can stand for one that was not followed.
        if (type === 'tag') gaps.push('ticket names a tag whose commit was not placed');
      } else {
        const oid = match[1];
        const placed = placement(git, caller, base, oid, states);
        if (placed.landed) namedOnMain += 1;
        else found += 1;
        out.push(`  ${id}: reachable, ${placed.text}`);
        if (placed.incomplete) gaps.push(placed.incomplete);
      }
    }
    if (!listed) out.push('  no commit id found in the text');
  }

  const incomplete = gaps.length ? ` INCOMPLETE (${[...new Set(gaps)].join('; ')}): absence is not proof.` : '';
  const unread = !ticketText.error && ticketText.value === null ? ' Ticket text not checked (no --ticket-file).' : '';
  const skippedNumbers = passedOver.length
    ? ` Not resolved as commits, and not counted: ${passedOver.join(', ')}.`
    : '';
  out.push(
    '',
    (found
      ? `RESULT: prior work found for ${code}. Read it before starting.`
      : gaps.length
        ? `RESULT: prior-work status unknown for ${code}.`
        : namedOnMain
          ? `RESULT: no unlanded work seen for ${code}; the ticket names ${namedOnMain} commit(s) already on main, so check that none of them is this work.`
          : `RESULT: no prior work seen for ${code}.`) +
      incomplete +
      unread +
      skippedNumbers
  );
  return out.join('\n');
}

/** Whether every configured remote's branches were seen and their commits fetched. */
const allFetched = (states) =>
  states.length > 0 && states.every((state) => state.visible && (state.heads.length === 0 || state.fetched));

/** Branches of this clone, tracking ones included, and of the fetched servers that contain `oid`. */
function holders(git, caller, oid, states) {
  const contains = (run, ...scopes) => run(['for-each-ref', `--contains=${oid}`, '--format=%(refname)', ...scopes]);
  // Asking git which of them contain an object that is absent here only fails.
  const local = caller(['cat-file', '--batch-check'], { input: `${oid}\n` });
  const absent = local.ok && local.out.trim() === `${oid} missing`;
  const here = absent ? { ok: true, out: '' } : contains(caller, 'refs/heads', 'refs/remotes');
  const there = contains(git, 'refs/prior');
  const names = new Set(here.ok ? lines(here.out).map((ref) => ref.replace(/^refs\/(heads|remotes)\//, '')) : []);
  const fetched = new Set(there.ok ? lines(there.out) : []);
  for (const state of states) {
    for (const head of state.heads) if (fetched.has(head.local)) names.add(`${state.names[0]}/${head.name}`);
  }
  if (!here.ok || !there.ok || !allFetched(states)) {
    const known = names.size ? `; known holders: ${[...names].map(printable).join(', ')}` : '';
    return {
      text: `not checked: branch-holder probes incomplete${known}`,
      incomplete: 'branch holders not fully checked',
    };
  }
  if (!names.size) return { text: 'on no checked local or fetched branch', incomplete: null };
  const list = [...names].map(printable);
  const more = list.length > 4 ? ` and ${list.length - 4} more` : '';
  return { text: `on ${list.slice(0, 4).join(', ')}${more}`, incomplete: null };
}

function placement(git, caller, base, oid, states) {
  if (!base)
    return { text: 'not checked: published main is not visible', incomplete: 'ticket commit placement not checked' };
  const onMain = isAncestor(git, oid, base);
  if (onMain.value === null) {
    return {
      text: `not checked: published-main ancestry (${onMain.reason})`,
      incomplete: 'ticket commit ancestry not checked',
    };
  }
  if (onMain.value) return { text: 'on main', incomplete: null, landed: true };
  const parents = git(['rev-list', '--parents', '-n', '1', oid]);
  if (!parents.ok) {
    return {
      text: `not checked: commit parents (${parents.reason || 'git rev-list failed'})`,
      incomplete: 'ticket patch comparison not checked',
    };
  }
  const merge = parents.out.trim().split(' ').length > 2;
  let landed = 'not on main by history; a merge commit, whose own changes are not compared, ';
  if (!merge) {
    const patch = git(['cherry', base, oid, `${oid}^`]);
    if (!patch.ok) {
      return {
        text: `not checked: patch comparison (${patch.reason || 'git cherry failed'})`,
        incomplete: 'ticket patch comparison not checked',
      };
    }
    const rows = lines(patch.out);
    if (rows.length !== 1 || !/^[+-] [0-9a-f]{40,64}$/i.test(rows[0])) {
      return {
        text: 'not checked: patch comparison returned no usable commit row',
        incomplete: 'ticket patch comparison malformed',
      };
    }
    landed = rows[0].startsWith('-')
      ? 'on main by patch identity; an equivalent squashed or rebased change is not ruled out, '
      : 'no matching patch identity on main; an equivalent squashed or rebased change is not ruled out, ';
  }
  const where = holders(git, caller, oid, states);
  const localObject = caller(['cat-file', '--batch-check'], { input: `${oid}\n` });
  if (!localObject.ok) {
    return {
      text: `not checked: local object visibility (${localObject.reason || 'git failed'})`,
      incomplete: 'ticket local object visibility not checked',
    };
  }
  const localRows = lines(localObject.out);
  const localMatch = localRows.length === 1 ? /^([^\s]+) (commit|missing)(?:\s|$)/i.exec(localRows[0]) : null;
  if (!localMatch || localMatch[1].toLowerCase() !== oid.toLowerCase()) {
    return {
      text: 'not checked: malformed local cat-file response',
      incomplete: 'ticket local object visibility malformed',
    };
  }
  const text =
    localMatch[2].toLowerCase() === 'commit' ? landed + where.text : `${landed}only on a remote; ${where.text}`;
  return { text, incomplete: merge ? 'ticket merge commit not compared' : where.incomplete };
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

export function inspect({ cwd, number, ticketFile, environment = process.env, spawn = spawnSync, cleanup = rmSync }) {
  const env = { ...environment, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const name of LOCATION_VARS) delete env[name];
  const caller = runner(cwd, env, [], spawn);
  const common = caller(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) throw new Error(`not a readable git repository (${common.reason})`);
  const top = caller(['rev-parse', '--show-toplevel']);
  const root = top.ok ? top.out.trim() : cwd;
  const refs = caller(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes']);
  if (!refs.ok) throw new Error(`local branches could not be read (${refs.reason})`);
  const localRefs = new Map(lines(refs.out).map((l) => l.split(' ')));
  const trees = caller(['worktree', 'list', '--porcelain', '-z']);
  const ticketText = { value: null, error: null };
  if (ticketFile) {
    try {
      const bytes = readFileSync(resolve(cwd, ticketFile));
      const text = bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8');
      if (text.includes('\0')) ticketText.error = 'the ticket file is not readable text';
      else ticketText.value = text;
    } catch (err) {
      ticketText.error = `could not read the ticket file (${err.code ?? 'error'})`;
    }
  }
  const configuredSsh = caller(['config', '--get', 'core.sshCommand']);
  const ssh = configuredSsh.ok ? configuredSsh.out.trim() : 'ssh -o BatchMode=yes -o ConnectTimeout=15';

  const temp = mkdtempSync(join(tmpdir(), 'ticket-prior-work-'));
  let result;
  let failure;
  try {
    const init = runner(temp, env, [], spawn)(['init', '--bare', '--quiet', '--template=', temp]);
    if (!init.ok) throw new Error(`could not create the temporary repository (${init.reason})`);
    writeFileSync(join(temp, 'objects', 'info', 'alternates'), join(common.out.trim(), 'objects') + '\n');
    const settings = [
      // A directory that is never made: Git for Windows cannot take the null device as a path.
      `core.hooksPath=${join(temp, 'no-hooks')}`,
      `core.sshCommand=${ssh}`,
      'gc.auto=0',
      'maintenance.auto=false',
      'fetch.writeCommitGraph=false',
      // Keep what arrives as a pack: unpacking would touch the timestamps of borrowed objects.
      'fetch.unpackLimit=1',
      'http.lowSpeedLimit=1',
      'http.lowSpeedTime=20',
    ];
    const git = runner(temp, env, [`--git-dir=${temp}`, ...settings.flatMap((s) => ['-c', s])], spawn);
    result = report({
      git,
      caller,
      root,
      number,
      ticketText,
      remotes: remotesOf(caller, root),
      localRefs,
      worktrees: trees.ok ? parseWorktrees(trees.out) : null,
    });
  } catch (err) {
    failure = err;
  }
  let cleanupError;
  try {
    cleanup(temp, { recursive: true, force: true });
  } catch (err) {
    cleanupError = err;
  }
  if (failure) {
    if (cleanupError) {
      throw new Error(
        `${failure.message}; isolated repository cleanup also failed at ${printable(temp)} (${printable(cleanupError.message)})`
      );
    }
    throw failure;
  }
  if (cleanupError) {
    const reportLines = result.split('\n');
    const resultLine = reportLines.at(-1);
    if (/^RESULT: no (prior|unlanded) work seen /.test(resultLine)) {
      const notes = resultLine.match(/ (Ticket text not checked|Not resolved as commits).*$/)?.[0] ?? '';
      reportLines[reportLines.length - 1] =
        `RESULT: prior-work status unknown for PEWORK-${number}. INCOMPLETE (temporary repository cleanup failed): absence is not proof.${notes}`;
      result = reportLines.join('\n');
    }
    const cleanupPath = existsSync(temp)
      ? 'Isolated path may remain and needs cleanup'
      : 'Isolated path could not be confirmed after cleanup failed';
    result += `\nTemporary repository cleanup failed; the report above is preserved. ${cleanupPath}: ${printable(temp)} (${printable(cleanupError.message)})`;
  }
  return result;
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
