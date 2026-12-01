#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  assertSupportedPlatform,
  evaluatePlatform,
  MINIMUM_GIT_VERSION,
  parseGitVersion,
  versionAtLeast,
} from './lib/platform.mjs';

function decodeMountPath(value) {
  return value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
}

export function linuxFilesystemForPath(cwd, mountInfo) {
  const target = resolve(cwd);
  const entries = String(mountInfo ?? '')
    .split('\n')
    .map((line) => {
      const split = line.split(' - ');
      if (split.length !== 2) return null;
      const left = split[0].split(' ');
      const right = split[1].split(' ');
      return { mountpoint: decodeMountPath(left[4] ?? ''), type: right[0] ?? 'unknown' };
    })
    .filter(Boolean)
    .filter(({ mountpoint }) => {
      const rel = relative(mountpoint, target);
      return isAbsolute(mountpoint) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
    })
    .sort((a, b) => b.mountpoint.length - a.mountpoint.length);
  return entries[0] ?? null;
}

function macFilesystemForPath(cwd, mountOutput) {
  const target = resolve(cwd);
  const entries = String(mountOutput ?? '')
    .split('\n')
    .map((line) => {
      const match = line.match(/^.+ on (.+) \(([^()]*)\)$/);
      if (!match) return null;
      return { mountpoint: decodeMountPath(match[1]), type: match[2].includes('local') ? 'local' : 'remote' };
    })
    .filter(Boolean)
    .filter(({ mountpoint }) => {
      const rel = relative(mountpoint, target);
      return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
    })
    .sort((a, b) => b.mountpoint.length - a.mountpoint.length);
  return entries[0] ?? null;
}

export function inspectFilesystem({ platform = process.platform, cwd = process.cwd(), mountInfo, mountOutput } = {}) {
  let mounted;
  try {
    if (platform === 'linux') {
      mounted = linuxFilesystemForPath(cwd, mountInfo ?? readFileSync('/proc/self/mountinfo', 'utf8'));
    } else if (platform === 'darwin') {
      mounted = macFilesystemForPath(
        cwd,
        mountOutput ?? execFileSync('mount', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      );
    } else return { ok: false, detail: 'filesystem check is unsupported on ' + platform };
  } catch (error) {
    return { ok: false, detail: 'could not inspect the checkout filesystem: ' + error.message };
  }

  if (!mounted) return { ok: false, detail: 'could not find the filesystem containing ' + cwd };
  const type = mounted.type.toLowerCase();
  const unsupported = /^(?:9p|v9fs|drvfs|nfs\d*|cifs|smbfs|smb3)$/.test(type) || type === 'remote';
  return {
    ok: !unsupported,
    detail: unsupported
      ? cwd + ' is on ' + mounted.type + '; use a local POSIX filesystem'
      : cwd + ' is on ' + mounted.type,
  };
}

function check(name, ok, detail) {
  return { name, ok: Boolean(ok), detail };
}

export function collectPlatformChecks({
  platform = process.platform,
  env = process.env,
  nodeVersion = process.versions.node,
  gitOutput,
  perlAvailable,
  filesystem,
} = {}) {
  const platformResult = evaluatePlatform({ platform, env });
  const nodeParts = String(nodeVersion).replace(/^v/, '').split('.').map(Number);
  const gitParts = parseGitVersion(gitOutput);
  const checks = [
    check('platform', platformResult.supported, platformResult.message ?? platform + ' is supported'),
    check('node', versionAtLeast(nodeParts, [24, 0, 0]), 'Node ' + nodeVersion + '; requires >=24'),
    check(
      'git',
      gitParts !== null && versionAtLeast(gitParts),
      (gitOutput ?? 'Git unavailable') + '; requires >=' + MINIMUM_GIT_VERSION.join('.')
    ),
    check('perl-flock', perlAvailable, perlAvailable ? 'Perl Fcntl is available' : 'perl -MFcntl -e1 failed'),
    check('filesystem', filesystem?.ok, filesystem?.detail ?? 'filesystem was not checked'),
  ];
  return { checks, ok: checks.every((item) => item.ok), platformResult };
}

export function main({ env = process.env, platform = process.platform, write = console.log } = {}) {
  const platformResult = assertSupportedPlatform({ platform, env, log: write });
  let gitOutput = null;
  let perlAvailable = false;
  try {
    gitOutput = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();
  } catch {}
  try {
    execFileSync('perl', ['-MFcntl', '-e', 'exit 0'], { stdio: 'ignore' });
    perlAvailable = true;
  } catch {}
  const filesystem = inspectFilesystem({ platform });
  const report = collectPlatformChecks({ platform, env, gitOutput, perlAvailable, filesystem });
  for (const item of report.checks) write((item.ok ? 'PASS' : 'FAIL') + ' ' + item.name + ': ' + item.detail);
  if (platformResult.bypassed) write(platformResult.message);
  if (!report.ok) return 1;
  write('Platform checks passed.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write('doctor:platform: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  }
}
