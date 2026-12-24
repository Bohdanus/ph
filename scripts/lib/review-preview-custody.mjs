import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { probeOperationMarkers } from './git-operation-marker-status.mjs';
import { samePath } from './path-identity.mjs';
import { assertNativeWslCaller, assertNativeWslFleet } from './wsl-task-fleet.mjs';

const MAX_OUTPUT = 32 * 1024 * 1024;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const oid = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const splitNul = (value) => value.toString('utf8').split('\0').filter(Boolean);

// Repository settings that would write the index, run a program or hide a change.
const SAFE_CONFIG = [
  ['core.fsmonitor', 'false'],
  ['core.untrackedCache', 'false'],
  // git diff rewrites the index for touched files even with optional locks off.
  ['diff.autoRefreshIndex', 'false'],
  ['core.trustctime', 'true'],
  ['core.checkStat', 'default'],
  // Otherwise a regular file holding the target passes for a tracked symlink.
  ['core.symlinks', 'true'],
  ['status.showStash', 'false'],
  ...(process.platform === 'win32' ? [] : [['core.fileMode', 'true']]),
];

function git(cwd, args, extraConfig = [], input = undefined) {
  // Config goes through the environment because -c cannot express a key containing "=".
  const config = [...SAFE_CONFIG, ...extraConfig];
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      // A partial clone would otherwise fetch and store missing objects. Older Git
      // versions ignore the first variable, so also refuse every transport.
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: 'none',
      GIT_CONFIG_COUNT: String(config.length),
      ...Object.fromEntries(
        config.flatMap(([key, value], i) => [
          ['GIT_CONFIG_KEY_' + i, key],
          ['GIT_CONFIG_VALUE_' + i, value],
        ])
      ),
    },
    maxBuffer: MAX_OUTPUT,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    timeout: 15_000,
  });
}
const line = (cwd, args) => git(cwd, args).toString('utf8').trim();

// Content filters are arbitrary programs and can report an edited file as clean.
// Blank every configured driver so Git compares the raw bytes instead.
function disabledFilters(cwd) {
  let raw;
  try {
    raw = git(cwd, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.']);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  // A key that does not survive decoding would leave its real driver enabled.
  if (!Buffer.from(raw.toString('utf8')).equals(raw)) throw new Error('filter-name-unsupported');
  return splitNul(raw).map((key) => [key, key.endsWith('.required') ? 'false' : '']);
}

// ident and working-tree-encoding can make different file bytes compare as unchanged.
function convertsContent(cwd) {
  const tracked = git(cwd, ['ls-files', '-z']);
  if (!tracked.length) return false;
  const fields = git(cwd, ['check-attr', '-z', '--stdin', 'ident', 'working-tree-encoding'], [], tracked)
    .toString('utf8')
    .split('\0');
  return fields.some((value, i) => i % 3 === 2 && value !== 'unspecified' && value !== 'unset');
}

// Git status omits FIFOs, sockets and devices. Symlinks and ignored directories are not entered.
function specialFiles(root, ignored) {
  const found = [];
  const skip = new Set(ignored);
  const pending = [''];
  while (pending.length) {
    const prefix = pending.pop();
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (path === '.git' || entry.isFile() || entry.isSymbolicLink()) continue;
      if (!entry.isDirectory()) found.push({ kind: 'special', path });
      else if (!skip.has(path + '/')) pending.push(path + '/');
    }
  }
  return found;
}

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

const ACTIONS = {
  'owner-not-named': 'Name the owner who holds custody of this checkout.',
  'untracked-hash-unavailable': 'Inspect the untracked entries by hand; at least one cannot be hashed safely.',
  'source-ref-mismatch': 'Confirm the intended source tip; the ref does not resolve to the pinned commit.',
  'main-ref-mismatch': 'Confirm the intended main tip; the ref does not resolve to the pinned commit.',
  'merge-head-absent': 'Confirm whether a merge was prepared here; no MERGE_HEAD exists.',
  'merge-head-unknown': 'Inspect MERGE_HEAD; it could not be read as commit IDs.',
  'merge-target-mismatch': 'Identify who prepared this merge; its target is not the pinned source.',
  'head-not-pinned-main': 'Confirm the base; HEAD is not the pinned main commit.',
  'other-operation-present': 'Resolve or explain the other Git operation in progress.',
  'operation-state-unknown': 'Inspect the Git operation markers; they could not be read.',
  'merge-autostash-present': 'Recover the uncommitted edits held in MERGE_AUTOSTASH; do not abort or delete it.',
  'content-conversion-unsupported': 'Compare files using ident or working-tree-encoding by hand; edits can be hidden.',
  'filter-name-unsupported': 'Remove or rename the filter driver whose name is not valid UTF-8.',
  'index-locked': 'Find the process holding index.lock and wait for it; do not delete the lock.',
  'index-visibility-unsupported': 'Review assume-unchanged, skip-worktree or sparse entries; they hide edits.',
  'index-tree-unavailable': 'Resolve the index; it cannot be expressed as one tree.',
  'index-conflicted': 'Resolve the conflicted paths listed in the inventory.',
  'worktree-not-clean': 'Preserve or account for the unstaged and untracked paths in the inventory.',
  'locally-hidden-files': 'Account for files ignored only by local exclude rules; see the ignored list.',
  'checkout-moved': 'Stop concurrent work in this checkout, then take a new receipt.',
};

// Hash only bounded untracked entries. Never follow a symlink or return contents.
export function untrackedDigest(checkout, paths) {
  const root = realpathSync(checkout);
  const entries = [];
  let total = 0;
  for (const { path } of paths.filter((p) => p.kind === 'untracked')) {
    if (!path || isAbsolute(path) || path.split('/').some((part) => part === '..' || part === '.')) return null;
    const full = resolve(root, path);
    const parentIsReal = () => realpathSync(dirname(full)) === dirname(full);
    let fd;
    try {
      if (!parentIsReal()) return null;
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
      const opened = fstatSync(fd);
      if (
        !parentIsReal() ||
        opened.dev !== stat.dev ||
        opened.ino !== stat.ino ||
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

/**
 * Read one explicit registered checkout. No Git object, ref or index writes.
 * A complete receipt records custody only. It does not prove that the staged tree is
 * what merging the pinned commits produces, so mergeResult always says so. To hand the
 * ticket to a successor, pass this evidence to king-stale-handoff-receipt.mjs.
 */
export function reviewPreviewCustody({
  owner,
  checkout,
  sourceRef,
  sourceSha,
  mainRef = 'refs/heads/main',
  mainSha,
} = {}) {
  const custodian = typeof owner === 'string' && /^[^\p{C}]{1,200}$/u.test(owner.trim()) ? owner.trim() : null;
  const result = { version: 1, status: 'unknown', owner: custodian, mergeResult: 'not-verified', issues: [] };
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
    // Git updates the shared file's timestamp whenever it reads a split index.
    if (readdirSync(privateDir).some((name) => name.startsWith('sharedindex.')))
      throw new Error('split-index-unsupported');
    const filters = disabledFilters(root);
    const read = (args) => git(root, args, filters);
    const locked = () => readdirSync(privateDir).includes('index.lock');
    const wasLocked = locked();
    const autostash = () => readdirSync(privateDir).includes('MERGE_AUTOSTASH');
    const hadAutostash = autostash();
    const operations = probeOperationMarkers(privateDir);
    const head = line(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const merge = marker(gitPath(root, 'MERGE_HEAD'));
    const index = git(root, ['ls-files', '--stage', '-z']);
    // Git reads a submodule in a child process that does not inherit these settings.
    if (splitNul(index).some((entry) => entry.startsWith('160000 '))) throw new Error('gitlink-unsupported');
    const flags = git(root, ['ls-files', '-v', '-z']);
    const hiddenIndex = splitNul(flags).some((entry) => !entry.startsWith('H '));
    const sparse = line(root, ['config', '--type=bool', '--default=false', '--get', 'core.sparseCheckout']) !== 'false';
    let tree = indexTree(index, line(root, ['rev-parse', '--show-object-format']));
    // Intent-to-add entries are omitted from a real written tree.
    const visible = read(['diff', '--cached', '--raw', '--no-renames', '--ita-visible-in-index', '--no-ext-diff']);
    const invisible = read(['diff', '--cached', '--raw', '--no-renames', '--ita-invisible-in-index', '--no-ext-diff']);
    if (!visible.equals(invisible)) tree = null;
    const status = read(['status', '--porcelain=v2', '-z', '--untracked-files=all']);
    const staged = read(['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames']);
    const unstaged = read(['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames']);
    const rows = splitNul(status);
    // Rename records have a second path. Disable rename detection in status for simple inventory.
    const inventory = splitNul(read(['status', '--no-renames', '--porcelain=v2', '-z', '--untracked-files=all']));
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
    // Ignored files are disclosed. Those hidden only by rules outside the checkout block.
    const others = ['ls-files', '--others', '--directory', '--no-empty-directory', '-z'];
    const ignored = splitNul(read([...others, '--ignored', '--exclude-standard'])).sort();
    paths.push(...specialFiles(root, ignored));
    const untracked = paths.filter((p) => p.kind === 'untracked').map((p) => p.path);
    const locallyHidden = splitNul(read([...others, '--exclude-per-directory=.gitignore'])).some(
      (path) => !untracked.some((known) => known === path || (path.endsWith('/') && known.startsWith(path)))
    );
    const issues = result.issues;
    if (!custodian) issues.push('owner-not-named');
    if (operations.operations.some((entry) => entry.operation !== 'merge' && entry.operation !== null))
      issues.push('other-operation-present');
    if (operations.gitDirStatus.state !== 'readable' || operations.unknown.length)
      issues.push('operation-state-unknown');
    if (hadAutostash) issues.push('merge-autostash-present');
    if (convertsContent(root)) issues.push('content-conversion-unsupported');
    if (wasLocked) issues.push('index-locked');
    if (locallyHidden) issues.push('locally-hidden-files');
    if (untrackedHash === null) issues.push('untracked-hash-unavailable');
    const pins = () => [refMatches(root, sourceRef, sourceSha), refMatches(root, mainRef, mainSha)];
    const [sourcePinned, mainPinned] = pins();
    if (!sourcePinned) issues.push('source-ref-mismatch');
    if (!mainPinned) issues.push('main-ref-mismatch');
    if (merge.status !== 'present') issues.push('merge-head-' + merge.status);
    else if (merge.heads.length !== 1 || merge.heads[0] !== sourceSha) issues.push('merge-target-mismatch');
    if (head !== mainSha) issues.push('head-not-pinned-main');
    if (hiddenIndex || sparse) issues.push('index-visibility-unsupported');
    if (!tree) issues.push('index-tree-unavailable');
    if (paths.some((p) => p.kind === 'conflict')) issues.push('index-conflicted');
    if (paths.some((p) => p.kind === 'untracked' || p.kind === 'special' || (p.xy && p.xy[1] !== '.')))
      issues.push('worktree-not-clean');
    // Paths and hashes only. No diff or file contents are returned.
    Object.assign(result, {
      checkout: root,
      commonGitDir: common,
      privateGitDir: privateDir,
      head,
      merge,
      indexTree: tree,
      inventory: paths,
      ignored,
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
      (!wasLocked && locked()) ||
      hadAutostash !== autostash() ||
      !index.equals(finalIndex) ||
      !flags.equals(git(root, ['ls-files', '-v', '-z'])) ||
      !staged.equals(read(['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames'])) ||
      !unstaged.equals(read(['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames'])) ||
      untrackedHash !== untrackedDigest(root, paths) ||
      pins().join() !== [sourcePinned, mainPinned].join() ||
      head !== finalHead ||
      JSON.stringify(merge) !== JSON.stringify(finalMerge) ||
      !status.equals(read(['status', '--porcelain=v2', '-z', '--untracked-files=all']))
    )
      issues.push('checkout-moved');
    result.status = issues.length ? 'owner-intervention' : 'receipt-complete';
  } catch (error) {
    result.issues.push(error.message && /^[a-z-]+$/.test(error.message) ? error.message : 'unreadable-git-state');
  }
  result.checklist = result.issues.map((issue) => ({
    owner: custodian,
    issue,
    action: ACTIONS[issue] ?? 'Inspect this checkout by hand; it could not be read safely.',
  }));
  return result;
}
