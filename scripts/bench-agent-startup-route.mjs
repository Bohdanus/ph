#!/usr/bin/env node
/**
 * What the repository tells an agent to read before it works, at two git refs. Read-only: it reads blobs with
 * `git show` and prints tables. Token figures are characters divided by four, an approximation; cached input and
 * billing are not measured.
 *
 *   node scripts/bench-agent-startup-route.mjs --base <ref> --candidate <ref> [--queue-lib <scripts/lib dir>]
 *
 * `--queue-lib` points at a directory holding `king-pr-queue.mjs` to compare its compact and full worker output
 * on a synthetic 160-item queue.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1]);
const base = args.get('--base');
const candidate = args.get('--candidate');
if (!base || !candidate) {
  console.error('Usage: bench-agent-startup-route.mjs --base <ref> --candidate <ref> [--queue-lib <dir>]');
  process.exit(2);
}

const git = (...params) =>
  execFileSync('git', params, { encoding: 'utf8', maxBuffer: 1 << 25, stdio: ['ignore', 'pipe', 'pipe'] });
const succeeds = (...params) => {
  try {
    git(...params);
    return true;
  } catch {
    return false;
  }
};
for (const ref of [base, candidate]) {
  if (!succeeds('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)) {
    console.error(`Unknown commit: ${ref}`);
    process.exit(2);
  }
}
/** A document the measurement depends on: when it cannot be read the run fails, it never counts as empty. */
const read = (ref, file) => git('show', `${ref}:${file}`);
/** For the text comparison only, where a document may exist on one side: absent is an answer, a failed read is not. */
const readIfPresent = (ref, file) => (git('ls-tree', '--name-only', ref, '--', file).trim() ? read(ref, file) : '');
const bytes = (text) => Buffer.byteLength(text);
const tokens = (text) => Math.ceil(text.length / 4);
const row = (...cells) => console.log(`| ${cells.join(' | ')} |`);
const head = (...cells) => {
  row(...cells);
  row(...cells.map(() => '---'));
};

/** `## ` sections; the text before the first heading is its own section. */
const sections = (text) => text.split(/^(?=## )/m).filter((part) => part.trim());
const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * q)] ?? 0;
const handoffSections = (ref) => sections(read(ref, 'HANDOFF.md')).map(bytes);

/**
 * Per role: what the ref's own AGENTS.md says to read unconditionally (`must`), and the documents it sends that role
 * to (`follow`, counted whole as the upper bound). Every route names the sentence it rests on.
 */
const ROUTES = {
  base: {
    says: ['Read [HANDOFF.md](HANDOFF.md). Git governs code'],
    implementer: { must: ['AGENTS.md', 'HANDOFF.md'], follow: ['docs/TESTING.md', 'e2e/README.md'] },
    reviewer: { must: ['AGENTS.md', 'HANDOFF.md'], follow: ['docs/CODE-REVIEW.md'] },
    publisher: { must: ['AGENTS.md', 'HANDOFF.md'], follow: ['docs/PUBLICATION-GUARD.md'] },
  },
  candidate: {
    says: ['## Read for your role', 'read only the matching sections'],
    implementer: { must: ['AGENTS.md'], matched: true, follow: ['docs/TESTING.md', 'e2e/README.md'] },
    reviewer: { must: ['AGENTS.md'], follow: ['docs/CODE-REVIEW.md'] },
    publisher: { must: ['AGENTS.md'], follow: ['docs/PUBLICATION-GUARD.md'] },
  },
};
const refs = { base, candidate };
for (const [name, route] of Object.entries(ROUTES)) {
  const agents = read(refs[name], 'AGENTS.md');
  for (const sentence of route.says) {
    if (!agents.includes(sentence)) {
      console.error(`${refs[name]}: AGENTS.md no longer says "${sentence}"; the ${name} route is stale.`);
      process.exit(1);
    }
  }
}

const resolved = (ref) => git('rev-parse', '--short=9', `${ref}^{commit}`).trim();
console.log(`\n## Required reading per role (${resolved(base)} -> ${resolved(candidate)})\n`);
head('role', 'version', 'unconditional bytes', '~tokens', 'followed docs, if whole (bytes)');
for (const role of ['implementer', 'reviewer', 'publisher']) {
  for (const name of ['base', 'candidate']) {
    const route = ROUTES[name][role];
    const must = route.must.map((file) => read(refs[name], file)).join('');
    const follow = route.follow.reduce((sum, file) => sum + bytes(read(refs[name], file)), 0);
    row(role, name, bytes(must), tokens(must), follow);
  }
}
const parts = handoffSections(candidate);
console.log(
  `\nThe candidate implementer also reads the HANDOFF.md sections that match the change: ${parts.length} sections, ` +
    `median ${quantile(parts, 0.5)} B, 90th percentile ${quantile(parts, 0.9)} B, largest ${Math.max(...parts)} B.`
);

// One ticket: the pickup reply carries the first 2,000 characters of the body and the last 800 of the evidence, and
// AGENTS.md then requires the complete row. Sizes are the median and 90th percentile of body plus evidence over
// open P0 and P1 King cards on 2 January 2027.
console.log('\n## One ticket (same in both versions)\n');
head('read', 'bytes', '~tokens');
const pickup = (size) =>
  JSON.stringify({
    status: 'claimed',
    code: 'PEWORK-0000',
    agent_id: '0'.repeat(36),
    attempt: 1,
    lease_until: '2027-01-02T00:00:00.000000+00:00',
    lane: 'implementation',
    title: 'x'.repeat(100),
    body: 'x'.repeat(Math.min(size, 2000)),
    body_truncated: size > 2000,
    evidence_tail: 'x'.repeat(800),
    review_dependencies: [],
    next: 'x'.repeat(420),
  });
for (const [label, size] of [
  ['median', 5053],
  ['90th percentile', 9898],
]) {
  const reply = pickup(size);
  row(`${label}: pickup reply`, bytes(reply), tokens(reply));
  row(`${label}: complete row read afterwards`, size, Math.ceil(size / 4));
}

/** Blank-line separated blocks, whitespace collapsed; headings and fragments under 40 characters are skipped. */
const blocks = (text) =>
  text
    .split(/\n\s*\n/)
    .map((block) => block.replace(/\s+/g, ' ').trim())
    .filter((block) => block.length >= 40);
// The two trees themselves, so a change made only on the base side is counted; a rename lists both names.
const changed = git('diff', '--name-only', '--no-renames', base, candidate, '--', '*.md').split('\n').filter(Boolean);
const corpus = [...new Set([...changed, 'AGENTS.md', 'docs/ORCHESTRATION.md'])]
  .map((file) => readIfPresent(candidate, file).replace(/\s+/g, ' '))
  .join(' ');

console.log('\n## Text of the base documents that the candidate no longer carries word for word\n');
console.log('A block listed here was reworded or removed; moved text is found and not listed.\n');
head('document', 'blocks', 'not found', 'bytes not found');
const lost = [];
for (const file of changed) {
  const before = blocks(readIfPresent(base, file));
  if (!before.length) continue;
  const missing = before.filter((block) => !corpus.includes(block));
  lost.push(...missing.map((block) => ({ file, block })));
  row(
    file,
    before.length,
    missing.length,
    missing.reduce((sum, block) => sum + bytes(block), 0)
  );
}
console.log('');
for (const { file, block } of lost) console.log(`- ${file}: ${block.slice(0, 110)}`);

const guide = read(candidate, 'docs/ORCHESTRATION.md').replace(/\s+/g, ' ');
const old = blocks(read(base, 'docs/ORCHESTRATION.md'));
const moved = old.filter((block) => !guide.includes(block) && corpus.includes(block));
console.log(
  `\nOrchestration text moved out of the routine guide into detail documents: ${moved.length} of ${old.length} ` +
    `blocks, ${moved.reduce((sum, block) => sum + bytes(block), 0)} B.`
);

if (args.has('--queue-lib')) {
  const lib = path.resolve(args.get('--queue-lib'), 'king-pr-queue.mjs');
  const { projectReviewQueue, formatReviewQueue } = await import(pathToFileURL(lib).href);
  const sha = (n) => n.toString(16).padStart(40, 'b');
  const tip = 'a'.repeat(40);
  const now = Date.parse('2027-01-02T12:00:00Z');
  const numbers = Array.from({ length: 160 }, (_, i) => i + 1);
  const identity = (n) => ({ repository: 'Bohdanus/ph', number: n, headSha: sha(n), baseSha: tip });
  const report = projectReviewQueue(
    {
      acquiredAt: '2027-01-02T12:00:00Z',
      evidenceInventoryComplete: true,
      originTip: tip,
      mirrorTip: tip,
      pullRequestLimit: 200,
      cardTotal: 0,
      cards: [],
      pullRequests: numbers.map((n) => ({
        number: n,
        state: 'OPEN',
        isDraft: n % 9 === 0,
        headRefOid: sha(n),
        baseRefOid: tip,
        baseRefName: 'main',
        updatedAt: '2027-01-02T11:00:00Z',
        author: { login: 'someone' },
        headRepository: { name: 'ph' },
        headRepositoryOwner: { login: 'Bohdanus' },
        mergeable: n % 11 === 0 ? 'CONFLICTING' : 'MERGEABLE',
        statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: n % 5 ? 'SUCCESS' : 'FAILURE' }],
      })),
      evidence: numbers.map((n) => ({
        number: n,
        coverage: {
          ...identity(n),
          acquiredAt: '2027-01-02T12:00:00Z',
          outcome: 'complete',
          receipt: { id: 'bench-' + n, readRange: { ...identity(n), complete: true } },
        },
        handoff: { headSha: sha(n), at: '2027-01-02T11:00:00Z', writer: 'released', deltaAuthors: ['author-1'] },
      })),
    },
    { now }
  );
  console.log('\n## Review queue output on 160 synthetic pull requests\n');
  head('form', 'rows', 'bytes', '~tokens');
  for (const [form, text] of [
    ['compact', formatReviewQueue(report)],
    ['--full', formatReviewQueue(report, { full: true })],
    ['--json', JSON.stringify(report)],
  ])
    row(form, report.rows.length, bytes(text), tokens(text));
}
