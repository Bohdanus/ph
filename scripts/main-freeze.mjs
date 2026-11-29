#!/usr/bin/env node
import { hasLandLock } from './lib/ph-lock/land-context.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { readOperations } from './lib/git-operation-state.mjs';
import { pathToFileURL } from 'node:url';

import { convergeCheckout, freezeCheckout, freezeStatus, thawCheckout } from './lib/landing/converge.mjs';
import { cleanupStaleLandingToken } from './lib/landing/cas.mjs';
import { assertSupportedPlatform } from './lib/platform.mjs';
import { resolvePaths } from './main-landing.mjs';
import { acquire as acquirePhLock } from './lib/ph-lock/index.mjs';

function gitText(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'git command failed').trim());
  return String(result.stdout ?? '').trim();
}

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), acquireLock = acquirePhLock } = {}) {
  assertSupportedPlatform();
  const [action] = argv;
  if (!['freeze', 'thaw', 'status', 'converge'].includes(action)) {
    process.stderr.write('Usage: node scripts/main-freeze.mjs <freeze|thaw|status|converge>\n');
    return 2;
  }

  try {
    const paths = resolvePaths(cwd);
    if (action === 'status') {
      process.stdout.write(
        JSON.stringify({
          mainPath: paths.mainPath,
          frozen: freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir }),
        }) + '\n'
      );
      return 0;
    }

    const lock = hasLandLock
      ? null
      : await acquireLock('land', {
          cwd: paths.mainPath,
          command: action === 'converge' ? 'main:converge' : 'main:freeze ' + action,
          log: (line) => process.stderr.write(line + '\n'),
        });
    try {
      if (lock && !lock.protected) throw new Error('land lock is unavailable; refusing to change the main mirror');
      if (action === 'freeze') {
        const status = gitText(['status', '--porcelain=v1', '--untracked-files=all'], paths.mainPath);
        if (status || readOperations(paths.mainGitDir).length > 0) {
          throw new Error(
            'designated main has local changes or a Git operation in progress; preserve and resolve them before freezing'
          );
        }
        if (existsSync(paths.lockDir)) throw new Error('landing owner state exists; refusing to freeze main');
        process.stdout.write(JSON.stringify(freezeCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir })) + '\n');
        return 0;
      }
      if (action === 'thaw') {
        process.stdout.write(JSON.stringify(thawCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir })) + '\n');
        return 0;
      }

      const target = gitText(['rev-parse', '--verify', 'refs/heads/main^{commit}'], paths.mainPath);
      const result = convergeCheckout({
        cwd: paths.mainPath,
        gitDir: paths.mainGitDir,
        commonDir: paths.commonDir,
        newSha: target,
      });
      if (result.ok) cleanupStaleLandingToken(paths.commonDir, target);
      process.stdout.write(JSON.stringify(result) + '\n');
      return result.ok ? 0 : 1;
    } finally {
      await lock?.release?.();
    }
  } catch (error) {
    process.stderr.write('main-freeze: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 1;
  }
}

function runUnderLandLock(command) {
  const script = resolve(process.argv[1]);
  const supervisor = resolve(import.meta.dirname, 'ph-land-command.mjs');
  const result = spawnSync(process.execPath, [supervisor, '--', process.execPath, script, ...command], {
    cwd: process.cwd(),
    env: process.env,
    windowsHide: true,
    stdio: 'inherit',
  });
  if (result.error) {
    process.stderr.write('main-freeze: could not start land supervisor: ' + result.error.message + '\n');
    return 1;
  }
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const action = process.argv[2];
  const command =
    hasLandLock || action === 'status' ? main() : Promise.resolve(runUnderLandLock(process.argv.slice(2)));
  command.then((code) => {
    process.exitCode = code;
  });
}
