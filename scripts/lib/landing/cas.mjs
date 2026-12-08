import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findTakeovers } from '../../merge-takeover-guard.mjs';
import { buildLandingMessage, hasRequiredTrailers } from './message.mjs';
import { faultPoint } from '../fault-injection.mjs';

function gitResult(args, { cwd, env = process.env, input, timeout = 60_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    input,
    timeout,
    windowsHide: true,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('git ' + args.join(' ') + ': ' + result.error.message);
  return { status: result.status ?? 1, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

function gitText(args, options) {
  const result = gitResult(args, options);
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  }
  return result.stdout.trim();
}

function failure(exitCode, reason, retry, message, extras = {}) {
  return { exitCode, status: 'failed', reason, retry, message, ...extras };
}

function writeOutcome(outcome, { write = console.log, error = console.error } = {}) {
  const line = '[main-landing:cas] ' + JSON.stringify(outcome);
  (outcome.exitCode === 0 ? write : error)(line);
}

function validatePins(cwd, pins, env) {
  const currentMain = gitText(['rev-parse', '--verify', 'refs/heads/main^{commit}'], { cwd, env });
  if (currentMain !== pins.mainSha) {
    return failure(
      2,
      'main-moved',
      true,
      'main is now ' + currentMain + '; sync the candidate, review it, and rerun the gates',
      { currentMain }
    );
  }

  gitText(['check-ref-format', '--branch', pins.branch], { cwd, env });
  const candidate = gitText(['rev-parse', '--verify', 'refs/heads/' + pins.branch + '^{commit}'], { cwd, env });
  if (candidate !== pins.incomingSha) {
    return failure(2, 'candidate-moved', false, 'source branch no longer points to the reviewed candidate');
  }

  const ancestor = gitResult(['merge-base', '--is-ancestor', pins.mainSha, pins.incomingSha], { cwd, env });
  if (ancestor.status !== 0) {
    return failure(2, 'candidate-base-mismatch', false, 'candidate is not based on the pinned main commit');
  }

  const mergeTree = gitResult(
    ['merge-tree', '--write-tree', '--merge-base=' + pins.mainSha, pins.mainSha, pins.incomingSha],
    { cwd, env }
  );
  if (mergeTree.status !== 0) {
    return failure(
      2,
      'merge-conflict',
      false,
      (mergeTree.stderr || mergeTree.stdout || 'candidate conflicts with main').trim()
    );
  }
  const computedTree = mergeTree.stdout.trim().split(/\s+/)[0];
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(computedTree)) {
    return failure(2, 'merge-tree-invalid', false, 'git merge-tree did not return a full tree object id');
  }
  if (computedTree !== pins.treeSha) {
    return failure(2, 'reviewed-tree-mismatch', false, 'computed merge tree differs from the reviewed tree');
  }
  const mainTree = gitText(['rev-parse', pins.mainSha + '^{tree}'], { cwd, env });
  if (computedTree === mainTree) {
    return failure(2, 'empty-landing', false, 'candidate merge has no tree changes');
  }
  return { mainSha: currentMain, treeSha: computedTree };
}

function writeLandingToken(commonDir, token, expectedNew, expectedOld) {
  const directory = join(commonDir, 'ph-landing');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const target = join(directory, 'token');
  const temporary = join(directory, 'token.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp');
  const content = JSON.stringify({ token, expectedNew, expectedOld, createdAt: new Date().toISOString() }) + '\n';
  writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, target);
  return target;
}

function removeOurToken(path, token) {
  if (!path || !existsSync(path)) return;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (record.token === token) rmSync(path, { force: true });
  } catch {
    // A token that cannot be read is preserved for operator inspection.
  }
}

export function cleanupStaleLandingToken(commonDir, currentMain) {
  const path = join(commonDir, 'ph-landing', 'token');
  if (!existsSync(path)) return false;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (record.expectedOld !== currentMain && record.expectedNew !== currentMain) return false;
    rmSync(path, { force: true });
    return true;
  } catch {
    // Malformed state is preserved for operator inspection.
    return false;
  }
}

export function runCasShadow({ cwd, pins, actualCommit, env = process.env, takeoverGuard = findTakeovers } = {}) {
  try {
    gitText(['check-ref-format', '--branch', pins.branch], { cwd, env });
    const incoming = gitText(['rev-parse', '--verify', 'refs/heads/' + pins.branch + '^{commit}'], { cwd, env });
    if (incoming !== pins.incomingSha) throw new Error('candidate branch moved after the legacy landing');
    const ancestor = gitResult(['merge-base', '--is-ancestor', pins.mainSha, pins.incomingSha], { cwd, env });
    if (ancestor.status !== 0) throw new Error('candidate no longer has the pinned main as an ancestor');
    const mergeTree = gitResult(
      ['merge-tree', '--write-tree', '--merge-base=' + pins.mainSha, pins.mainSha, pins.incomingSha],
      { cwd, env }
    );
    if (mergeTree.status !== 0) throw new Error('pinned merge-tree no longer computes cleanly');
    const tree = mergeTree.stdout.trim().split(/\s+/)[0];
    if (tree !== pins.treeSha) throw new Error('recomputed tree differs from the reviewed tree pin');
    const guard = takeoverGuard({ cwd, head: pins.mainSha, incoming: pins.incomingSha, resultTree: tree });
    const takeovers = Array.isArray(guard) ? guard : (guard.takeovers ?? []);
    if (takeovers.length > 0) throw new Error('takeover guard returned findings for the recomputed merge tree');
    const parents = gitText(['rev-list', '--parents', '-n', '1', actualCommit], { cwd, env }).split(/\s+/).slice(1);
    const actualTree = gitText(['rev-parse', actualCommit + '^{tree}'], { cwd, env });
    const actualMessage = gitText(['show', '-s', '--format=%B', actualCommit], { cwd, env });
    const expectedMessage = buildLandingMessage(pins.branch, pins.chatId);
    if (
      parents.length !== 2 ||
      parents[0] !== pins.mainSha ||
      parents[1] !== pins.incomingSha ||
      actualTree !== pins.treeSha ||
      actualMessage !== expectedMessage ||
      !hasRequiredTrailers(actualMessage, {
        cwd,
        env,
        expectedBranch: pins.branch,
        expectedChat: pins.chatId,
      })
    ) {
      throw new Error('legacy landing parents, tree, or message differ from the CAS result');
    }
    return { status: 'shadow-ok', commit: actualCommit, parents, tree: actualTree, branch: pins.branch };
  } catch (caught) {
    return {
      status: 'shadow-mismatch',
      branch: pins?.branch ?? null,
      message: caught instanceof Error ? caught.message : String(caught),
    };
  }
}

export function recordCasShadow(commonDir, outcome) {
  const directory = join(commonDir, 'ph-landing');
  const logPath = join(directory, 'shadow.ndjson');
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    let previous = null;
    try {
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
      previous = lines.length ? JSON.parse(lines.at(-1)) : null;
    } catch {}
    const record = {
      ...outcome,
      at: new Date().toISOString(),
      consecutiveMatches:
        outcome.status === 'shadow-ok'
          ? previous?.status === 'shadow-ok' && Number.isInteger(previous.consecutiveMatches)
            ? previous.consecutiveMatches + 1
            : 1
          : 0,
    };
    appendFileSync(logPath, JSON.stringify(record) + '\n', { mode: 0o600 });
    return record;
  } catch (caught) {
    return { ...outcome, logError: caught instanceof Error ? caught.message : String(caught) };
  }
}

export async function landCas({
  cwd,
  commonDir,
  pins,
  env = process.env,
  takeoverGuard = findTakeovers,
  converge = async () => ({ ok: false, reason: 'converge-not-configured' }),
  releaseClaims = async () => false,
  write = console.log,
  error = console.error,
  beforeCompareAndSwap,
} = {}) {
  let tempDir;
  let tokenPath;
  let token;
  let refAdvanced = false;
  try {
    const verified = validatePins(cwd, pins, env);
    if (verified.status === 'failed') {
      writeOutcome(verified, { write, error });
      return verified;
    }

    const status = gitText(['status', '--porcelain=v1', '--untracked-files=all'], { cwd, env });
    if (status) {
      const outcome = failure(2, 'main-checkout-dirty', false, 'designated main checkout must be clean before landing');
      writeOutcome(outcome, { write, error });
      return outcome;
    }
    const operationMarkers = ['MERGE_HEAD', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];
    for (const marker of operationMarkers) {
      const markerPath = gitText(['rev-parse', '--git-path', marker], { cwd, env });
      if (existsSync(join(cwd, markerPath))) {
        const outcome = failure(2, 'main-operation-in-progress', false, 'main checkout contains ' + marker);
        writeOutcome(outcome, { write, error });
        return outcome;
      }
    }

    const guard = takeoverGuard({
      cwd,
      head: pins.mainSha,
      incoming: pins.incomingSha,
      resultTree: verified.treeSha,
    });
    const takeovers = Array.isArray(guard) ? guard : (guard.takeovers ?? []);
    if (takeovers.length > 0) {
      const outcome = failure(3, 'takeover-guard', false, 'landing changes files owned by the target side', {
        takeovers,
      });
      writeOutcome(outcome, { write, error });
      return outcome;
    }

    const message = buildLandingMessage(pins.branch, pins.chatId);
    if (
      !hasRequiredTrailers(message, {
        cwd,
        env,
        expectedBranch: pins.branch,
        expectedChat: pins.chatId,
      })
    ) {
      const outcome = failure(2, 'landing-message-invalid', false, 'landing message trailers do not match the pins');
      writeOutcome(outcome, { write, error });
      return outcome;
    }

    faultPoint('after-verify');
    tempDir = mkdtempSync(join(tmpdir(), 'ph-cas-land-'));
    const messagePath = join(tempDir, 'message.txt');
    writeFileSync(messagePath, message, { mode: 0o600 });
    const newCommit = gitText(
      ['commit-tree', verified.treeSha, '-p', pins.mainSha, '-p', pins.incomingSha, '-F', messagePath],
      { cwd, env }
    );
    const parents = gitText(['rev-list', '--parents', '-n', '1', newCommit], { cwd, env }).split(/\s+/).slice(1);
    const committedTree = gitText(['rev-parse', newCommit + '^{tree}'], { cwd, env });
    const committedMessage = gitText(['show', '-s', '--format=%B', newCommit], { cwd, env });
    if (
      parents.length !== 2 ||
      parents[0] !== pins.mainSha ||
      parents[1] !== pins.incomingSha ||
      committedTree !== verified.treeSha ||
      !hasRequiredTrailers(committedMessage, {
        cwd,
        env,
        expectedBranch: pins.branch,
        expectedChat: pins.chatId,
      })
    ) {
      const outcome = failure(2, 'landing-commit-invalid', false, 'created commit does not match the reviewed pins');
      writeOutcome(outcome, { write, error });
      return outcome;
    }

    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
    faultPoint('after-commit-tree');
    token = randomBytes(16).toString('hex');
    tokenPath = writeLandingToken(commonDir, token, newCommit, pins.mainSha);
    if (beforeCompareAndSwap) await beforeCompareAndSwap({ newCommit, oldCommit: pins.mainSha });
    faultPoint('before-update-ref');

    const update = gitResult(['update-ref', '-m', 'land ' + pins.branch, 'refs/heads/main', newCommit, pins.mainSha], {
      cwd,
      env: { ...env, PH_LANDING_TOKEN: token },
    });
    if (update.status !== 0) {
      const currentMain = gitText(['rev-parse', '--verify', 'refs/heads/main^{commit}'], { cwd, env });
      const moved = currentMain !== pins.mainSha;
      const outcome = failure(
        2,
        moved ? 'main-moved' : 'compare-and-swap-refused',
        moved,
        moved
          ? 'main is now ' + currentMain + '; sync the candidate, review it, and rerun the gates'
          : (update.stderr || update.stdout || 'git update-ref refused the landing').trim(),
        { currentMain }
      );
      writeOutcome(outcome, { write, error });
      return outcome;
    }
    refAdvanced = true;
    faultPoint('after-update-ref');
    removeOurToken(tokenPath, token);
    tokenPath = null;

    let convergeResult;
    try {
      convergeResult = await converge({ oldSha: pins.mainSha, newSha: newCommit });
    } catch (caught) {
      convergeResult = { ok: false, reason: caught instanceof Error ? caught.message : String(caught) };
    }
    if (!convergeResult?.ok) {
      write('[main-landing:cas] converge pending: ' + String(convergeResult?.reason ?? 'unknown error'));
    }

    try {
      faultPoint('before-merge-release');
      await releaseClaims({ previousBase: pins.mainSha, newBase: newCommit });
    } catch (caught) {
      error(
        '[main-landing:cas] merge claim cleanup failed: ' + (caught instanceof Error ? caught.message : String(caught))
      );
    }

    const outcome = {
      exitCode: 0,
      status: 'landed',
      commit: newCommit,
      parents,
      tree: verified.treeSha,
      branch: pins.branch,
      chat: pins.chatId,
      converged: convergeResult?.ok === true,
      convergeReason: convergeResult?.ok === true ? null : String(convergeResult?.reason ?? 'unknown error'),
    };
    writeOutcome(outcome, { write, error });
    return outcome;
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    const outcome = failure(
      refAdvanced ? 0 : 2,
      refAdvanced ? 'landed-with-followup-error' : 'cas-error',
      false,
      message,
      {
        landed: refAdvanced,
      }
    );
    writeOutcome(outcome, { write, error });
    return outcome;
  } finally {
    removeOurToken(tokenPath, token);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}
