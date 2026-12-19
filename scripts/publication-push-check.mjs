#!/usr/bin/env node
/**
 * The pre-push step for a push that may update `main`: `publication-push-check.mjs <remote> <url>`, with git's
 * ref lines on stdin. Exit 0: a verified leg of the running publication (skip the gate). Exit 3: not a
 * publication push (the hook goes on as before). Anything else: refuse the push.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { checkPublicationPush } from './lib/publication-batch.mjs';
import { publicationGraphEnv } from './lib/publication-git-graph.mjs';
import { resolveKeepalive, sanitizeFailure } from './lib/ssh-origin-keepalive.mjs';
import { pinnedGit } from './lib/pinned-git-transport.mjs';

export const NOT_A_PUBLICATION = 3;

export function runCli(
  [remoteName = '', remoteUrl = ''],
  {
    cwd = process.cwd(),
    input,
    write = (line) => process.stderr.write(`${line}\n`),
    check = checkPublicationPush,
    networkGit = pinnedGit,
  } = {}
) {
  const gitResult = (args) => {
    let env = process.env;
    if (args[0] === 'ls-remote' && args[1] === '--exit-code') {
      const plan = resolveKeepalive({ remote: 'origin', operation: 'push', cwd, env, gitResult });
      if (plan.applied) env = { ...env, ...plan.env };
      // The confirmation must use the same pinned endpoint as the publisher.
      // Source-local URL rewrites can change after the preceding check.
      try {
        return { status: 0, stdout: networkGit(args, { cwd, env }), stderr: '' };
      } catch (error) {
        return {
          status: error.gitStatus ?? 1,
          stdout: error.gitStdout ?? '',
          stderr: sanitizeFailure(error.gitStderr ?? error.message),
        };
      }
    }
    const result = spawnSync('git', args, { cwd, env: publicationGraphEnv(env), encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  let verdict;
  try {
    verdict = check({ cwd, remoteName, remoteUrl, input, gitResult });
  } catch (error) {
    verdict = { kind: 'refuse', reason: `the publication check failed: ${error.message}` };
  }
  if (verdict.kind === 'other') return NOT_A_PUBLICATION;
  if (verdict.kind === 'verified') {
    write(`pre-push: ${verdict.sha.slice(0, 9)} passed the publication gate before the first push; not re-running it.`);
    return 0;
  }
  write(
    `pre-push: REFUSED: ${verdict.reason}. Publish main with: node scripts/publish-main.mjs --sha <full-sha> (it runs the gate once and pushes origin, then mirror).`
  );
  return 1;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2), { input: readFileSync(0, 'utf8') });
}
