/**
 * PEWORK-410: one publication gate for the pair of pushes that publish `main`.
 *
 * `publish-main` runs the gate once, before the first ref write, on a clean checkout of the exact candidate, and
 * records a proof bound to what it gated: the commit and tree, the two remote tips it started from, the push
 * destinations, the gate definition, the environment and the time. Each leg's pre-push hook verifies that proof
 * instead of running the gate again, and a push to `main` of origin or mirror without it is refused.
 *
 * The proof is a convenience between cooperating processes of one honest machine, not a security boundary:
 * whoever can write the git common directory can also run `git push --no-verify`.
 */
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PUBLISH_GATE_COMMANDS } from '../gate-push.mjs';
import { runQuiet } from '../quiet-command.mjs';
import { processIsAlive } from './owned-lock.mjs';
import {
  gateDefinitionHash,
  gitCommonDir,
  snapshotWorktree,
  STAMP_MAX_AGE_MS,
  stampEnvironment,
  treeOfCommit,
} from './push-gate-stamp.mjs';

export const BATCH_VERSION = 2;
export const BATCH_FILE = 'ph-publication-batch.json';
/** Version the local CI disposition separately so unresolved version-2 push proofs keep their existing meaning. */
export const CI_PRECONDITION_VERSION = 1;
/** Exact reviewed ci.yml blob: every main push in this workflow gets a distinct run and cannot cancel the prior run. */
export const NON_CANCELLING_CI_WORKFLOW_BLOB = 'ffd2185bd4098f0ae47864558fffd3015196a761';
/** The full reviewed workflow directory; another workflow can share a concurrency group with ci.yml. */
export const NON_CANCELLING_WORKFLOWS_TREE = 'df60e6a817c76a36ced854d0caf740264ff25645';
/**
 * Every reviewed (workflow directory tree, ci.yml blob) pair, each accepted only as a pair. The second one skips the
 * heavy jobs of a draft pull request (PEWORK-2274) and leaves the concurrency of `main` pushes as it was.
 */
export const NON_CANCELLING_WORKFLOW_PINS = Object.freeze([
  Object.freeze({ workflowTree: NON_CANCELLING_WORKFLOWS_TREE, workflowBlob: NON_CANCELLING_CI_WORKFLOW_BLOB }),
  Object.freeze({
    workflowTree: '1a67f8a768b1c7228e1fbb38dededa27edace8ae',
    workflowBlob: '9053fbc6be49278021407c6590b6b8d24ba43128',
  }),
]);
/** A different promise than the pairs above, so it has a version and a kind of its own. */
export const COALESCING_CI_PRECONDITION_VERSION = 2;
/** Exact reviewed ci.yml blob: a main push never cancels a running run, but a newer arrival replaces a waiting one. */
export const COALESCING_CI_WORKFLOW_BLOB = '0b0847c3dd300b8a79ecc7164aaa90570cdee38e';
export const COALESCING_WORKFLOWS_TREE = 'aeb8e6484a38e708342540c4ec03f6e8613f0161';
/** Every reviewed workflow state. A receipt means what its own version and kind say, never what a later one says. */
const CI_PRECONDITIONS = Object.freeze([
  ...NON_CANCELLING_WORKFLOW_PINS.map((pin) =>
    Object.freeze({ version: CI_PRECONDITION_VERSION, kind: 'non-cancelling-ci', ...pin })
  ),
  Object.freeze({
    version: COALESCING_CI_PRECONDITION_VERSION,
    kind: 'pending-coalescing-ci',
    workflowTree: COALESCING_WORKFLOWS_TREE,
    workflowBlob: COALESCING_CI_WORKFLOW_BLOB,
  }),
]);
/** The lease `createPublicationGuard` holds for the whole publication. */
export const LEASE_FILE = 'ph-publication.lock';
/** Names the batch a push belongs to. It grants nothing by itself: every fact is checked against the proof. */
export const BATCH_ENV = 'PH_PUBLICATION_BATCH';
export const BATCH_MAX_AGE_MS = STAMP_MAX_AGE_MS;
/** Origin first: the order of the legs. */
export const PUBLICATION_REMOTES = Object.freeze(['origin', 'mirror']);
const MAIN_REF = 'refs/heads/main';

/**
 * A conservative local precondition for one exact, reviewed workflow directory tree and CI workflow blob. A missing,
 * unreadable or changed workflow returns null so the publisher takes its ordinary hosted-CI wait. The hook calls this
 * again for the pushed SHA.
 */
export function ciPreconditionForCandidate(sha, cwd, gitResult) {
  if (!/^[a-f0-9]{40}$/i.test(sha ?? '')) return null;
  try {
    const treeResult = gitResult(['ls-tree', sha, '--', '.github/workflows'], { cwd });
    const treeRow =
      treeResult?.status === 0
        ? /^040000 tree ([a-f0-9]{40})\t\.github\/workflows$/.exec(String(treeResult.stdout ?? '').trim())
        : null;
    const workflowTree = treeRow?.[1]?.toLowerCase() ?? '';
    const pin = CI_PRECONDITIONS.find((reviewed) => reviewed.workflowTree === workflowTree);
    if (!pin) return null;

    const workflowResult = gitResult(['ls-tree', sha, '--', '.github/workflows/ci.yml'], { cwd });
    const workflowRow =
      workflowResult?.status === 0
        ? /^100644 blob ([a-f0-9]{40})\t\.github\/workflows\/ci\.yml$/.exec(String(workflowResult.stdout ?? '').trim())
        : null;
    const workflowBlob = workflowRow?.[1]?.toLowerCase() ?? '';
    if (workflowBlob !== pin.workflowBlob) return null;
    return { version: pin.version, kind: pin.kind, workflowBlob, workflowTree };
  } catch {
    return null;
  }
}

/** Destinations are compared and stored as digests, so a URL that carries a credential is never written down. */
export const hashUrl = (url) => createHash('sha256').update(url).digest('hex');
export const hashDestinations = (urls) => [...new Set(urls)].map(hashUrl).sort();

export const currentGateHash = () => gateDefinitionHash(PUBLISH_GATE_COMMANDS);

/**
 * Every push URL of `remote` (`pushurl` and `pushInsteadOf` count). Throws when there is none to name.
 * @param {(args: string[]) => { status: number | null; stdout: string }} gitResult
 */
export function listPushUrls(remote, gitResult) {
  const listed = gitResult(['remote', 'get-url', '--push', '--all', remote]);
  const urls =
    listed.status === 0
      ? listed.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  if (urls.length === 0) throw new Error(`could not list the push URLs of ${remote}`);
  return [...new Set(urls)];
}

/** Whether `batch` still vouches for publishing `sha` now. Every doubt answers no. */
export function judgeBatch(batch, { sha, tree, destinations, gateHash, environment, now }) {
  const no = (reason) => ({ ok: false, reason });
  if (batch === null || typeof batch !== 'object') return no('there is no publication proof');
  if (batch.version !== BATCH_VERSION) return no('the proof has another format version');
  if (batch.sha !== sha) return no('the proof is for another commit');
  if (batch.tree !== tree) return no('the proof is for another tree');
  if (batch.gateHash !== gateHash) return no('the push gate definition changed since the proof');
  if (JSON.stringify(batch.environment) !== JSON.stringify(environment)) {
    return no('the proof was made in another environment (platform, architecture or Node)');
  }
  for (const remote of PUBLICATION_REMOTES) {
    if (JSON.stringify(batch.destinations?.[remote]) !== JSON.stringify(destinations[remote])) {
      return no(`the push destination of ${remote} changed since the proof`);
    }
  }
  const age = now - batch.passedAtMs;
  if (!Number.isFinite(age) || age < 0 || age > BATCH_MAX_AGE_MS) return no('the proof is older than its allowed age');
  return { ok: true };
}

/** The one proof of this clone: the lease allows one publication at a time. */
export function fileProofStore(commonDir) {
  const file = join(commonDir, BATCH_FILE);
  return {
    load() {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    },
    save(batch) {
      // Write beside the target and rename, so a hook never reads half a proof.
      const staging = `${file}.${process.pid}.tmp`;
      writeFileSync(staging, `${JSON.stringify(batch)}\n`);
      renameSync(staging, file);
    },
    /** Sets a proof that cannot be honoured aside, so it is kept for reading and never used again. */
    retire() {
      try {
        renameSync(file, `${file}.rejected`);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    },
  };
}

/**
 * The one gate of a publication. It tests the working tree, so the checkout must be the candidate, clean,
 * before and after.
 * @returns {Promise<{ status: number }>} 75 means the gate deferred (nothing ran); any other non-zero failed.
 */
export async function runCandidateGate({ sha, cwd, env, run = runQuiet, snapshot = snapshotWorktree }) {
  const assertCandidate = (when) => {
    const state = snapshot(cwd);
    if (state === null) throw new Error(`could not read the checkout ${when} the gate`);
    if (state.commitSha !== sha) {
      throw new Error(
        `the publication gate tests the checked-out tree, and ${when} the gate HEAD is ${state.commitSha.slice(0, 9)}, not the candidate ${sha.slice(0, 9)}. Check the candidate out in a clean task worktree and rerun; nothing was pushed.`
      );
    }
    if (!state.clean) {
      throw new Error(`the checkout is not clean ${when} the gate; nothing was pushed`);
    }
  };
  assertCandidate('before');
  const status = await run('npm', ['run', '--silent', 'gate:push'], {
    cwd,
    env: { ...env, PH_HEAVY_REQUIRE_PROTECTION: '1' },
  });
  if (status !== 0) return { status };
  assertCandidate('after');
  return { status: 0 };
}

function readLeaseHolder(commonDir) {
  try {
    return JSON.parse(readFileSync(join(commonDir, LEASE_FILE), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The pre-push decision for a push that may update `main`.
 *
 *   other     not a publication (no `main`, or a remote that is neither origin nor mirror): the hook goes on as before
 *   verified  a leg of the running publication, gated already
 *   refuse    any other push to `main` of origin or mirror
 *
 * @param {{ cwd: string; remoteName: string; remoteUrl: string; input: string; env?: NodeJS.ProcessEnv;
 *   gitResult: (args: string[]) => { status: number | null; stdout: string }; now?: number;
 *   environment?: object; isAlive?: (pid: number) => boolean }} options
 */
export function checkPublicationPush({
  cwd,
  remoteName,
  remoteUrl,
  input,
  env = process.env,
  gitResult,
  now = Date.now(),
  environment = stampEnvironment(),
  isAlive = processIsAlive,
}) {
  const lines = input
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/));
  if (!lines.some((line) => line[2] === MAIN_REF)) return { kind: 'other' };

  const urls = {};
  for (const remote of PUBLICATION_REMOTES) {
    try {
      urls[remote] = listPushUrls(remote, gitResult);
    } catch {
      urls[remote] = [];
    }
  }
  const named = PUBLICATION_REMOTES.includes(remoteName);
  if (!named && !PUBLICATION_REMOTES.some((remote) => urls[remote].includes(remoteUrl))) return { kind: 'other' };

  const refuse = (reason) => ({ kind: 'refuse', reason });
  const id = env[BATCH_ENV];
  if (!id) return refuse('a direct push to main of origin or mirror is not a publication');
  const commonDir = gitCommonDir(cwd);
  if (commonDir === null) return refuse('git did not report the repository directory');
  const batch = fileProofStore(commonDir).load();
  if (batch === null || batch.id !== id) return refuse('no publication proof matches this invocation');
  const holder = readLeaseHolder(commonDir);
  if (holder?.pid !== batch.publisherPid || !isAlive(batch.publisherPid)) {
    return refuse('the publication that wrote the proof is not running');
  }
  if (lines.length !== 1) return refuse('a publication pushes main and nothing else');
  if (!named || !urls[remoteName].includes(remoteUrl)) return refuse('the destination is not a configured one');

  const [, localSha, , remoteSha] = lines[0];
  const verdict = judgeBatch(batch, {
    sha: localSha,
    tree: treeOfCommit(cwd, localSha),
    destinations: Object.fromEntries(PUBLICATION_REMOTES.map((remote) => [remote, hashDestinations(urls[remote])])),
    gateHash: currentGateHash(),
    environment,
    now,
  });
  if (!verdict.ok) return refuse(verdict.reason);
  if (remoteSha !== batch.tips[remoteName]) return refuse(`${remoteName}/main is not at the tip the gate was run for`);
  const hasCiPrecondition = batch.ciPrecondition !== undefined && batch.ciPrecondition !== null;
  const expectedCiPrecondition = hasCiPrecondition ? ciPreconditionForCandidate(localSha, cwd, gitResult) : null;
  const receiptKeys =
    batch.ciPrecondition && typeof batch.ciPrecondition === 'object' && !Array.isArray(batch.ciPrecondition)
      ? Object.keys(batch.ciPrecondition).sort().join(',')
      : '';
  const exactPrecondition =
    receiptKeys === 'kind,version,workflowBlob,workflowTree' &&
    expectedCiPrecondition !== null &&
    batch.ciPrecondition.version === expectedCiPrecondition.version &&
    batch.ciPrecondition.kind === expectedCiPrecondition.kind &&
    batch.ciPrecondition.workflowBlob === expectedCiPrecondition.workflowBlob &&
    batch.ciPrecondition.workflowTree === expectedCiPrecondition.workflowTree;
  const ciAuthorization =
    (batch.ciReady === true && !hasCiPrecondition) || (batch.ciReady === false && exactPrecondition);
  if (!ciAuthorization || batch.legs?.[remoteName]?.state !== 'unknown') {
    return refuse('this leg is not in flight with a current CI-ready proof or exact workflow precondition');
  }
  if (remoteName === 'mirror') {
    if (batch.legs?.origin?.state !== 'delivered') {
      return refuse('origin has not been delivered in this batch, and origin goes first');
    }
    if (urls.origin.length !== 1 || urls.mirror.length !== 1) return refuse('each remote must have one push URL');
    const expectedOrigin = batch.legs.origin.tip ?? localSha;
    if (
      !/^[0-9a-f]{40}$/.test(expectedOrigin) ||
      (expectedOrigin !== localSha && gitResult(['merge-base', '--is-ancestor', localSha, expectedOrigin]).status !== 0)
    ) {
      return refuse('the recorded origin tip does not contain the candidate');
    }
    const originUrl = urls.origin[0];
    const resolved = gitResult(['ls-remote', '--get-url', '--', originUrl]);
    if (originUrl.startsWith('-') || resolved.status !== 0 || resolved.stdout.trim() !== originUrl) {
      return refuse('the origin push URL cannot be read without further URL rewriting');
    }
    const readback = gitResult(['ls-remote', '--exit-code', '--', originUrl, MAIN_REF]);
    const rows = (readback.stdout ?? '').trim().split('\n').filter(Boolean);
    const [sha, ref] = (rows[0] ?? '').trim().split(/\s+/);
    if (readback.status !== 0 || rows.length !== 1 || sha !== expectedOrigin || ref !== MAIN_REF) {
      return refuse('origin/main could not be confirmed at the candidate before mirror sync');
    }
  }
  return { kind: 'verified', sha: localSha };
}
