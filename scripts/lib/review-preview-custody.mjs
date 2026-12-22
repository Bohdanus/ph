import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, lstatSync, openSync, readFileSync, readSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { samePath } from './path-identity.mjs';
import { assertNativeWslCaller, assertNativeWslFleet } from './wsl-task-fleet.mjs';

const MAX_OUTPUT = 32 * 1024 * 1024;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const oid = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const splitNul = (value) => value.toString('utf8').split('\0').filter(Boolean);

function git(cwd, args) {
  return execFileSync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
    {
      cwd,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      maxBuffer: MAX_OUTPUT,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }
  );
}
const line = (cwd, args) => git(cwd, args).toString('utf8').trim();

function gitPath(cwd, name) {
  const path = line(cwd, ['rev-parse', '--git-path', name]);
  return isAbsolute(path) ? path : resolve(cwd, path);
}

function marker(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4096) return { status: 'unknown' };
    const value = readFileSync(path, 'utf8');
    const heads = value.trim().split(/\s+/);
    return heads.length && heads.every(oid)
      ? { status: 'present', heads, rawHash: hash(value) }
      : { status: 'unknown' };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'absent' : 'unknown' };
  }
}

// Compute the Git tree object ID from stage-zero index entries without write-tree.
// Git sorts a directory as if its name had a trailing slash.
function indexTree(raw, algorithm) {
  if (!['sha1', 'sha256'].includes(algorithm)) return null;
  const root = new Map();
  let start = 0;
  while (start < raw.length) {
    const end = raw.indexOf(0, start);
    if (end < 0) return null;
    const entry = raw.subarray(start, end);
    const tab = entry.indexOf(9);
    if (tab < 0) return null;
    const [mode, id, stage] = entry.subarray(0, tab).toString('ascii').split(' ');
    if (
      !['100644', '100755', '120000', '160000'].includes(mode) ||
      !oid(id) ||
      id.length !== (algorithm === 'sha1' ? 40 : 64) ||
      stage !== '0'
    )
      return null;
    const path = entry.subarray(tab + 1);
    const parts = [];
    let pos = 0;
    for (let i = 0; i <= path.length; i++) {
      if (i === path.length || path[i] === 47) {
        if (i === pos) return null;
        parts.push(path.subarray(pos, i));
        pos = i + 1;
      }
    }
    let dir = root;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const key = name.toString('hex');
      if (i === parts.length - 1) {
        if (dir.has(key)) return null;
        dir.set(key, { name, mode, id });
      } else {
        if (!dir.has(key)) dir.set(key, { name, children: new Map() });
        const child = dir.get(key);
        if (!child.children) return null;
        dir = child.children;
      }
    }
    start = end + 1;
  }
  function tree(entries, depth) {
    if (depth > 256) throw new Error('tree-depth');
    const items = [...entries.values()]
      .map((item) => ({
        ...item,
        sort: item.children ? Buffer.concat([item.name, Buffer.from('/')]) : item.name,
      }))
      .sort((a, b) => Buffer.compare(a.sort, b.sort));
    const data = Buffer.concat(
      items.flatMap((item) => [
        Buffer.from((item.children ? '40000' : item.mode) + ' '),
        item.name,
        Buffer.from([0]),
        Buffer.from(item.children ? tree(item.children, depth + 1) : item.id, 'hex'),
      ])
    );
    return createHash(algorithm)
      .update('tree ' + data.length + '\0')
      .update(data)
      .digest('hex');
  }
  return tree(root, 0);
}

function refMatches(cwd, ref, expected) {
  if (
    typeof ref !== 'string' ||
    !/^refs\/(heads|remotes)\/[A-Za-z0-9_./-]+$/.test(ref) ||
    ref.includes('..') ||
    !oid(expected)
  )
    return false;
  try {
    git(cwd, ['check-ref-format', ref]);
    return line(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']) === expected;
  } catch {
    return false;
  }
}

// Hash only bounded untracked entries. Never follow a symlink or return contents.
function untrackedDigest(root, paths) {
  const entries = [];
  let total = 0;
  for (const { path } of paths.filter((p) => p.kind === 'untracked')) {
    if (!path || isAbsolute(path) || path.split('/').some((part) => part === '..' || part === '.')) return null;
    const full = resolve(root, path);
    let fd;
    try {
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        entries.push([path, 'symlink', hash(readlinkSync(full, { encoding: 'buffer' }))]);
        continue;
      }
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024 || (total += stat.size) > MAX_OUTPUT) return null;
      fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const data = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < data.length) {
        const count = readSync(fd, data, offset, data.length - offset, offset);
        if (!count) return null;
        offset += count;
      }
      const after = lstatSync(full);
      if (
        data.length !== stat.size ||
        after.dev !== stat.dev ||
        after.ino !== stat.ino ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs
      )
        return null;
      entries.push([path, 'file', hash(data)]);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return hash(JSON.stringify(entries));
}

/** Read one explicit registered checkout. No Git object, ref or index writes. */
export function reviewPreviewCustody({ checkout, sourceRef, sourceSha, mainRef = 'refs/heads/main', mainSha } = {}) {
  const result = { version: 1, status: 'unknown', issues: [] };
  try {
    if (typeof checkout !== 'string' || !isAbsolute(checkout)) throw new Error('explicit-absolute-checkout-required');
    // Check native WSL paths before Git or realpath can probe a mounted worktree.
    assertNativeWslCaller(checkout);
    const root = realpathSync(checkout);
    const top = realpathSync(line(root, ['rev-parse', '--show-toplevel']));
    if (!samePath(root, top)) throw new Error('checkout-is-not-root');
    const common = realpathSync(resolve(root, line(root, ['rev-parse', '--git-common-dir'])));
    const privateDir = realpathSync(line(root, ['rev-parse', '--absolute-git-dir']));
    assertNativeWslFleet({ repoRoot: root, commonDir: common, mainPath: root, mainGitDir: privateDir });
    // Prove this checkout using its own Git metadata without probing every other checkout.
    if (samePath(common, privateDir)) {
      if (basename(common).toLowerCase() !== '.git' || !samePath(dirname(common), root))
        throw new Error('checkout-not-uniquely-registered');
    } else {
      if (!samePath(dirname(privateDir), join(common, 'worktrees')))
        throw new Error('checkout-not-uniquely-registered');
      const backlink = join(privateDir, 'gitdir');
      const stat = lstatSync(backlink);
      if (!stat.isFile() || stat.size > 4096) throw new Error('checkout-not-uniquely-registered');
      const target = readFileSync(backlink, 'utf8').trim();
      if (
        !target ||
        target.includes('\n') ||
        target.includes('\0') ||
        !samePath(resolve(privateDir, target), join(root, '.git'))
      )
        throw new Error('checkout-not-uniquely-registered');
    }
    const head = line(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const merge = marker(gitPath(root, 'MERGE_HEAD'));
    const index = git(root, ['ls-files', '--stage', '-z']);
    const flags = git(root, ['ls-files', '-v', '-z']);
    const hiddenIndex = splitNul(flags).some((entry) => !entry.startsWith('H '));
    const sparse = line(root, ['config', '--type=bool', '--default=false', '--get', 'core.sparseCheckout']) !== 'false';
    let tree = indexTree(index, line(root, ['rev-parse', '--show-object-format']));
    // Intent-to-add entries are omitted from a real written tree.
    const visible = git(root, ['diff', '--cached', '--raw', '--no-renames', '--ita-visible-in-index', '--no-ext-diff']);
    const invisible = git(root, [
      'diff',
      '--cached',
      '--raw',
      '--no-renames',
      '--ita-invisible-in-index',
      '--no-ext-diff',
    ]);
    if (!visible.equals(invisible)) tree = null;
    const status = git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
    const staged = git(root, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames']);
    const unstaged = git(root, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames']);
    const rows = splitNul(status);
    // Rename records have a second path. Disable rename detection in status for simple inventory.
    const inventory = splitNul(
      git(root, ['-c', 'status.renames=false', 'status', '--porcelain=v2', '-z', '--untracked-files=all'])
    );
    const paths = inventory.map((row) => {
      if (row.startsWith('? ')) return { kind: 'untracked', path: row.slice(2) };
      if (row.startsWith('1 ') || row.startsWith('u ')) {
        const fields = row.split(' ');
        const count = row.startsWith('u ') ? 10 : 8;
        return {
          kind: row.startsWith('u ') ? 'conflict' : 'tracked',
          xy: fields[1],
          path: fields.slice(count).join(' '),
        };
      }
      throw new Error('unrecognized-status-record');
    });
    const untrackedHash = untrackedDigest(root, paths);
    const issues = result.issues;
    if (untrackedHash === null) issues.push('untracked-hash-unavailable');
    if (!refMatches(root, sourceRef, sourceSha)) issues.push('source-ref-mismatch');
    if (!refMatches(root, mainRef, mainSha)) issues.push('main-ref-mismatch');
    if (merge.status !== 'present') issues.push('merge-head-' + merge.status);
    else if (merge.heads.length !== 1 || merge.heads[0] !== sourceSha) issues.push('merge-target-mismatch');
    if (head !== mainSha) issues.push('head-not-pinned-main');
    if (hiddenIndex || sparse) issues.push('index-visibility-unsupported');
    if (!tree) issues.push('index-tree-unavailable');
    if (paths.some((p) => p.kind === 'conflict')) issues.push('index-conflicted');
    if (paths.some((p) => p.kind === 'untracked' || (p.xy && p.xy[1] !== '.'))) issues.push('worktree-not-clean');
    // Paths and hashes only. No diff or file contents are returned.
    Object.assign(result, {
      checkout: root,
      commonGitDir: common,
      privateGitDir: privateDir,
      head,
      merge,
      indexTree: tree,
      inventory: paths,
      hashes: { indexEntries: hash(index), status: hash(status), staged: hash(staged), unstaged: hash(unstaged) },
      statusRecords: rows.length,
      untrackedHash,
      intended: { sourceRef, sourceSha, mainRef, mainSha },
    });
    // Refuse a receipt if the observed index, HEAD or merge target moved while reading.
    const finalIndex = git(root, ['ls-files', '--stage', '-z']);
    const finalHead = line(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const finalMerge = marker(gitPath(root, 'MERGE_HEAD'));
    if (
      !index.equals(finalIndex) ||
      !flags.equals(git(root, ['ls-files', '-v', '-z'])) ||
      !staged.equals(git(root, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames'])) ||
      !unstaged.equals(git(root, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames'])) ||
      untrackedHash !== untrackedDigest(root, paths) ||
      !refMatches(root, sourceRef, sourceSha) ||
      !refMatches(root, mainRef, mainSha) ||
      head !== finalHead ||
      JSON.stringify(merge) !== JSON.stringify(finalMerge) ||
      !status.equals(git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']))
    )
      issues.push('checkout-moved');
    result.status = issues.length ? 'owner-intervention' : 'receipt-complete';
  } catch (error) {
    result.issues.push(error.message && /^[a-z-]+$/.test(error.message) ? error.message : 'unreadable-git-state');
  }
  return result;
}
