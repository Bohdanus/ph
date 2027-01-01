import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sanitizeFailure } from './ssh-origin-keepalive.mjs';

function runGit(args, { cwd, env, timeout, exactOutput = false }) {
  const result = spawnSync('git', args, { cwd, env, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw Object.assign(new Error(sanitizeFailure(result.stderr || result.stdout || '') || 'git transport failed'), {
      gitStatus: result.status,
      gitStdout: result.stdout ?? '',
      gitStderr: result.stderr ?? '',
    });
  }
  return exactOutput ? result.stdout.replace(/\n$/, '') : result.stdout.trim();
}

// Only transport settings cross the boundary. In particular, URL rewrites, includes, remote names and
// hooksPath must never enter the isolated repository. Values stay in the child environment.
function transportEnvironment(env, config, emptyConfigPath, strictRead) {
  const isolated = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  for (const key of ['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT']) {
    if (env[key] !== undefined) isolated[key] = env[key];
  }
  Object.assign(isolated, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: emptyConfigPath,
    GIT_CONFIG_GLOBAL: emptyConfigPath,
  });
  const entries = config
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const split = entry.indexOf('\n');
      return split < 0 ? [entry, 'true'] : [entry.slice(0, split), entry.slice(split + 1)];
    })
    .filter(
      ([key]) =>
        /^(credential\.|http\.|core\.sshcommand$|ssh\.variant$)/i.test(key) &&
        // URL-specific settings can take precedence over a generic redirect setting.
        !(strictRead && /^http\.(?:.*\.)?followredirects$/i.test(key))
    );
  if (strictRead) {
    entries.push(['http.followRedirects', 'false']);
    isolated.GIT_ALLOW_PROTOCOL = 'https:ssh:file';
  }
  isolated.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([key, value], index) => {
    isolated[`GIT_CONFIG_KEY_${index}`] = key;
    isolated[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return isolated;
}

/**
 * Run network commands with private Git metadata. Rechecking an expanded URL in the source checkout cannot
 * prevent Git from reading a concurrent insteadOf/pushInsteadOf change when the command starts.
 * Pushes still run the source checkout's pre-push hook with its original environment and working directory.
 */
export function pinnedGit(args, { cwd, env = process.env, publicationRemote, hookRemote, strictRead = false }) {
  if (hookRemote !== undefined) {
    if (publicationRemote !== undefined && publicationRemote !== hookRemote)
      throw new Error('conflicting publication remotes');
    if (!['origin', 'mirror'].includes(hookRemote)) throw new Error('invalid publication hook remote');
  }
  if (!['ls-remote', 'fetch', 'push'].includes(args[0])) throw new Error('unsupported pinned Git operation');
  if (strictRead && args[0] !== 'ls-remote') throw new Error('strict pinned transport only supports ls-remote');
  const timeout = strictRead ? 60_000 : undefined;
  const source = { cwd, env, timeout };
  if (publicationRemote !== undefined) {
    if (args[0] !== 'push' || !['origin', 'mirror'].includes(publicationRemote) || !args[1]) {
      throw new Error('invalid publication remote');
    }
    const urls = runGit(['remote', 'get-url', '--push', '--all', publicationRemote], source)
      .split('\n')
      .filter(Boolean);
    if (urls.length !== 1 || urls[0] !== args[1]) throw new Error('publication remote does not match pinned URL');
  }
  const objects = runGit(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], source);
  const config = runGit(['config', '--null', '--list', '--includes'], source);
  const root = mkdtempSync(path.join(tmpdir(), 'ph-pinned-git-'));
  const repo = path.join(root, 'transport.git');
  try {
    // Git for Windows cannot read its `\\.\\nul` device as a config file. Use a real,
    // empty config file so the isolated transport stays portable across platforms.
    const emptyConfigPath = path.join(root, 'empty.gitconfig');
    writeFileSync(emptyConfigPath, '', { mode: 0o600 });
    const isolatedEnv = transportEnvironment(env, config, emptyConfigPath, strictRead);
    runGit(['init', '--bare', '--template=', repo], { cwd: root, env: isolatedEnv, timeout });
    writeFileSync(path.join(repo, 'objects', 'info', 'alternates'), `${objects}\n`);
    if (args[0] === 'push') {
      const hook = runGit(['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'], source);
      // A missing gate must never turn an isolated push into an ungated publication.
      accessSync(hook, constants.X_OK);
      const hooks = path.join(repo, 'hooks');
      mkdirSync(hooks, { recursive: true });
      const shim =
        `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const env = JSON.parse(process.env.PH_PINNED_HOOK_ENV);
delete env.PH_PINNED_HOOK_ENV;
const publicationRemote = ${JSON.stringify(publicationRemote ?? hookRemote ?? null)};
const pinnedUrl = ${JSON.stringify(args[1])};
if (publicationRemote && process.argv[3] !== pinnedUrl) {
  process.stderr.write('pinned push URL changed' + String.fromCharCode(10));
  process.exit(1);
}
const hookArgs = publicationRemote ? [publicationRemote, pinnedUrl] : process.argv.slice(2);
const input = ${JSON.stringify(path.join(repo, 'source-hook-input'))};
writeFileSync(input, readFileSync(0), { mode: 0o600 });
const result = spawnSync('git', [
  '-c', ${JSON.stringify(`core.hooksPath=${path.dirname(hook)}`)},
  'hook', 'run', ` +
        `'--to-stdin=' + input, 'pre-push', '--', ...hookArgs
], { cwd: ${JSON.stringify(path.resolve(cwd))}, env, stdio: 'inherit' });
if (result.error) process.stderr.write(result.error.message + String.fromCharCode(10));
process.exit(result.status ?? 1);
`;
      writeFileSync(path.join(hooks, 'pre-push'), shim, { mode: 0o700 });
      isolatedEnv.PH_PINNED_HOOK_ENV = JSON.stringify(env);
    }
    // Explicit Git metadata keeps the caller's working directory for relative SSH and credential helpers.
    const result = runGit(['--git-dir', repo, ...args], { cwd, env: isolatedEnv, timeout, exactOutput: strictRead });
    if (args[0] === 'fetch') {
      // The publisher's ancestry checks use the source object database. Import objects without updating
      // source refs or invoking a URL transport in the source repository.
      const ref = args.at(-1)?.split(':')[1];
      if (!ref?.startsWith('refs/codex/publish-main/')) throw new Error('invalid publication fetch ref');
      const sha = runGit(['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repo, env: isolatedEnv });
      const present = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { ...source, stdio: 'ignore' });
      if (present.status !== 0) {
        const bundle = path.join(root, 'fetched.bundle');
        const sourceHead = runGit(['rev-parse', '--verify', 'HEAD'], source);
        runGit(['bundle', 'create', bundle, ref, `^${sourceHead}`], { cwd: repo, env: isolatedEnv });
        runGit(['bundle', 'unbundle', bundle], source);
      }
      runGit(['update-ref', ref, sha], source);
    }
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
