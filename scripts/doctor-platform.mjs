#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import {
  assertSupportedPlatform,
  evaluatePlatform,
  MINIMUM_GIT_VERSION,
  parseGitVersion,
  versionAtLeast,
} from './lib/platform.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
function decodeMountPath(value) {
  return value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
}

// Filesystem types the doctor recognises. Anything outside both lists is "unknown" and does not qualify: a
// reassuring PASS needs positive evidence that the checkout is on a local POSIX filesystem.
// Known limit: a layered type (overlay, aufs, ecryptfs) says nothing about where its layers live, so it is accepted
// on its name alone.
const LOCAL_TYPES = new Set([
  'ext2',
  'ext3',
  'ext4',
  'xfs',
  'btrfs',
  'zfs',
  'f2fs',
  'jfs',
  'reiserfs',
  'bcachefs',
  'nilfs2',
  'ubifs',
  'tmpfs',
  'ramfs',
  'overlay',
  'overlayfs',
  'aufs',
  'ecryptfs',
]);
const REMOTE_TYPE_PATTERN =
  /^(?:9p|v9fs|drvfs|nfs\d*|cifs|smbfs|smb\d*|afs|ceph|glusterfs|lustre|ncpfs|coda|virtiofs|vboxsf|vmhgfs|prl_fs|fuse\.(?:sshfs|rclone|s3fs|gcsfuse|davfs2?|glusterfs|cephfs|smbnetfs|curlftpfs|nfs|vmhgfs-fuse))$/;

export function classifyFilesystemType(type) {
  const name = String(type ?? '')
    .trim()
    .toLowerCase();
  if (name === 'remote' || REMOTE_TYPE_PATTERN.test(name)) return 'remote';
  if (name === 'local' || LOCAL_TYPES.has(name)) return 'local';
  return 'unknown';
}

function onTargetPath(mountpoint, target) {
  const rel = relative(mountpoint, target);
  return isAbsolute(mountpoint) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

// Entries that share the winning mountpoint are mounts stacked on one path. The visible one is the top of the
// stack: its parent is the mount beneath it, so the top is the only entry that is nobody's parent. When the ids
// do not single one out, and the stacked entries disagree about the type, no entry is trusted.
function resolveStack(entries) {
  const stacked = entries.filter((entry) => resolve(entry.mountpoint) === resolve(entries[0].mountpoint));
  if (stacked.length === 1) return { ...stacked[0] };
  const tops = stacked.filter((entry) => !stacked.some((other) => other !== entry && other.parentId === entry.id));
  if (tops.length === 1) return { ...tops[0] };
  const kinds = new Set(stacked.map((entry) => classifyFilesystemType(entry.type)));
  const types = new Set(stacked.map((entry) => entry.type));
  if (types.size === 1 || (kinds.size === 1 && !kinds.has('unknown'))) return { ...stacked[0] };
  return { ...stacked[0], ambiguous: [...types] };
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
      return {
        id: Number.parseInt(left[0], 10),
        parentId: Number.parseInt(left[1], 10),
        mountpoint: decodeMountPath(left[4] ?? ''),
        type: right[0] ?? 'unknown',
      };
    })
    .filter(Boolean)
    .filter(({ mountpoint }) => onTargetPath(mountpoint, target))
    .sort((a, b) => b.mountpoint.length - a.mountpoint.length);
  return entries.length ? resolveStack(entries) : null;
}

function macFilesystemForPath(cwd, mountOutput) {
  const target = resolve(cwd);
  const entries = String(mountOutput ?? '')
    .split('\n')
    .map((line) => {
      const match = line.match(/^.+ on (.+) \(([^()]*)\)$/);
      if (!match) return null;
      return {
        mountpoint: decodeMountPath(match[1]),
        type: match[2].split(',').some((option) => option.trim() === 'local') ? 'local' : 'remote',
      };
    })
    .filter(Boolean)
    .filter(({ mountpoint }) => {
      const rel = relative(mountpoint, target);
      return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
    })
    .sort((a, b) => b.mountpoint.length - a.mountpoint.length);
  return entries.length ? resolveStack(entries) : null;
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
  if (mounted.ambiguous) {
    return {
      ok: false,
      detail:
        cwd +
        ' is under several mounts stacked on ' +
        mounted.mountpoint +
        ' (' +
        mounted.ambiguous.join(', ') +
        ') and the visible one cannot be established; use a local POSIX filesystem',
    };
  }
  const kind = classifyFilesystemType(mounted.type);
  if (kind === 'remote')
    return { ok: false, detail: cwd + ' is on ' + mounted.type + '; use a local POSIX filesystem' };
  if (kind === 'unknown') {
    return {
      ok: false,
      detail:
        cwd +
        ' is on ' +
        (mounted.type || 'an unnamed filesystem') +
        ', which is not recognised as a local POSIX filesystem; use a local ext4, xfs or btrfs checkout',
    };
  }
  return { ok: true, detail: cwd + ' is on ' + mounted.type };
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

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write('doctor:platform: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  }
}
