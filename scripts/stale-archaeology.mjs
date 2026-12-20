#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { devNull } from 'node:os';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const FULL_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SAFE_REF = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$/;
const MAX_ROWS = 40;
const MAX_PATCH_COMMITS = 500;
const MAX_OUTPUT = 2 * 1024 * 1024;
const USAGE = 'Usage: node scripts/stale-archaeology.mjs --base <ref> --head <ref> [--repo path] [--limit 1-40]';

function makeGit(cwd) {
  const env = { ...process.env };
  // Inspect the checkout named by cwd, not inherited hooks' Git context.
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_GRAFT_FILE: devNull,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  });
  return (args, { emptyOnOne = false } = {}) => {
    const run = spawnSync(
      'git',
      [
        '--no-pager',
        '-c',
        'core.warnAmbiguousRefs=true',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'advice.graftFileDeprecated=false',
        ...args,
      ],
      { cwd, env, timeout: 8000, maxBuffer: MAX_OUTPUT, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    if (run.error) throw new Error(`git ${args[0]} exceeded a resource limit or could not start (${run.error.code})`);
    if (run.status === 1 && emptyOnOne && !run.stderr.length) return Buffer.alloc(0);
    if (run.status !== 0 || run.stderr.length) {
      // Do not surface potentially sensitive configuration paths or terminal sequences.
      throw new Error(`git ${args[0]} did not return unambiguous evidence`);
    }
    return run.stdout;
  };
}

function resolve(git, ref) {
  if (
    typeof ref !== 'string' ||
    !SAFE_REF.test(ref) ||
    ref.includes('..') ||
    ref.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock')) ||
    ref.endsWith('.')
  ) {
    throw new Error('Use a literal ref name or full commit ID (revision expressions are not accepted).');
  }
  const resolved = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
    .toString()
    .trim();
  if (!FULL_OID.test(resolved)) throw new Error('Git did not resolve a commit ID.');
  return resolved;
}

function lines(buffer) {
  return buffer.toString('utf8').trimEnd().split('\n').filter(Boolean);
}

function nulEntries(buffer) {
  const result = [];
  for (let start = 0, end; (end = buffer.indexOf(0, start)) >= 0; start = end + 1) {
    result.push(buffer.subarray(start, end));
  }
  return result;
}

function netChanged(git, base, tip) {
  return nulEntries(
    git(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, tip, '--'])
  );
}

function classifyPaths(git, roots, base, head, limit) {
  if (roots.length !== 1) return { status: 'unavailable-no-single-merge-base' };
  try {
    const baseChanges = new Set(netChanged(git, roots[0], base).map((path) => path.toString('hex')));
    const headChanges = netChanged(git, roots[0], head);
    const overlap = headChanges.filter((path) => baseChanges.has(path.toString('hex')));
    const describe = (path) => ({
      ref: `path:${createHash('sha256').update(path).digest('hex')}`,
      path: path.toString('utf8').slice(0, 320),
    });
    return {
      status: 'compared-net-tree-changes-not-conflicts',
      counts: { base: baseChanges.size, head: headChanges.length, overlap: overlap.length },
      overlap: overlap.slice(0, limit).map(describe),
      headOnly: headChanges
        .filter((path) => !baseChanges.has(path.toString('hex')))
        .slice(0, limit)
        .map(describe),
      truncated: overlap.length > limit || headChanges.length - overlap.length > limit,
    };
  } catch {
    return { status: 'unavailable-git-error-or-resource-limit' };
  }
}

export function gatherStaleArchaeology({ cwd = process.cwd(), base, head, limit = 20 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ROWS)
    throw new Error('Limit must be an integer from 1 to 40.');
  const git = makeGit(cwd);
  if (git(['rev-parse', '--is-shallow-repository']).toString().trim() !== 'false') {
    throw new Error('Shallow history is not sufficient for an ancestry or patch-equivalence verdict.');
  }
  const upstream = resolve(git, base);
  const candidate = resolve(git, head);
  const range = `${upstream}...${candidate}`;
  const count = git(['rev-list', '--left-right', '--count', range])
    .toString()
    .trim()
    .match(/^(\d+)\s+(\d+)$/);
  if (!count) throw new Error('Git did not return commit counts.');
  const behind = Number(count[1]);
  const ahead = Number(count[2]);
  const roots = lines(git(['merge-base', '--all', upstream, candidate], { emptyOnOne: true }));
  const relationship =
    upstream === candidate
      ? 'same-tip'
      : !roots.length
        ? 'unrelated-histories'
        : ahead === 0
          ? 'head-contained-in-base'
          : behind === 0
            ? 'head-ahead-of-base'
            : 'diverged';

  const patchLabels = new Map();
  let patchAnalysis = 'non-merge-patch-id-only';
  if (!ahead) patchAnalysis = 'not-needed-head-contained';
  else if (!roots.length) patchAnalysis = 'skipped-unrelated-histories';
  else if (ahead + behind > MAX_PATCH_COMMITS) patchAnalysis = 'skipped-large-divergence';
  else if (behind > 0) {
    try {
      for (const line of lines(
        git(['rev-list', '--right-only', '--no-merges', '--cherry-mark', '--no-ext-diff', '--no-textconv', range])
      )) {
        const match = /^([+=])([a-f0-9]+)$/.exec(line);
        if (!match || !FULL_OID.test(match[2])) throw new Error('Unexpected Git patch comparison output.');
        patchLabels.set(match[2], match[1] === '=' ? 'patch-equivalent' : 'no-equivalent-found');
      }
    } catch {
      patchAnalysis = 'unavailable-git-error-or-resource-limit';
    }
  } else patchAnalysis = 'no-base-only-commits-to-compare';

  const commitFields = nulEntries(
    git([
      'log',
      '--no-show-signature',
      '--right-only',
      `--max-count=${limit}`,
      '--format=%H%x00%P%x00%cI%x00%s',
      '-z',
      range,
      '--',
    ])
  ).map((entry) => entry.toString('utf8'));
  if (commitFields.length % 4 !== 0) throw new Error('Git did not return well-formed commit metadata.');

  const commits = [];
  for (let i = 0; i < commitFields.length; i += 4) {
    const [oid, parents, committedAt, subject] = commitFields.slice(i, i + 4);
    if (!FULL_OID.test(oid)) throw new Error('Git returned an invalid commit ID.');
    commits.push({
      ref: `commit:${oid}`,
      oid,
      committedAt,
      subject: subject.slice(0, 200),
      classification:
        parents.split(' ').length > 1
          ? 'merge-not-patch-compared'
          : patchAnalysis === 'non-merge-patch-id-only'
            ? (patchLabels.get(oid) ?? 'not-compared')
            : patchAnalysis === 'no-base-only-commits-to-compare'
              ? 'no-equivalent-found'
              : 'not-compared',
    });
  }

  const paths = classifyPaths(git, roots, upstream, candidate, limit);
  return {
    schema: 'ph.stale-archaeology.v1',
    base: { ref: base, oid: upstream },
    head: { ref: head, oid: candidate },
    relationship,
    counts: { ahead, behind },
    mergeBases: roots,
    patchAnalysis,
    commits,
    truncated: { commits: ahead > commits.length, paths: paths.truncated ?? null },
    paths,
    citations: [
      ...new Set([
        ...[upstream, candidate, ...roots].map((oid) => `commit:${oid}`),
        ...commits.map(({ ref }) => ref),
        ...(paths.overlap ?? []).map(({ ref }) => ref),
        ...(paths.headOnly ?? []).map(({ ref }) => ref),
      ]),
    ],
    limits: [
      'Reports local committed history only; fetch is not performed and uncommitted work is not inspected.',
      'A patch ID match is not proof that the change remains present, nor does no match among base-only commits rule out a squash or rewrite.',
      'Path overlap is a net committed-tree comparison, not a merge simulation.',
    ],
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      repo: { type: 'string' },
      limit: { type: 'string', default: '20' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(USAGE);
  if (!values.base || !values.head || !/^\d{1,2}$/.test(values.limit)) throw new Error(USAGE);
  console.log(
    JSON.stringify(
      gatherStaleArchaeology({ cwd: values.repo, base: values.base, head: values.head, limit: Number(values.limit) }),
      null,
      2
    )
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
