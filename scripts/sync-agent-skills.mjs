#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireOwnedLock } from './lib/owned-lock.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = join(root, 'scripts', 'skill-sync-manifest.json');
const allowedProjectRoots = new Set(['.agents/skills', '.github/skills', '.kilo/skills']);
const allowedUserRoots = new Set(['.agents/skills', '.codex/skills', '.copilot/skills', '.kilo/skills']);
const usage =
  'Usage: node scripts/sync-agent-skills.mjs [--check|--sync] [--user] [--skill NAME]... [--overwrite-project-drift] [--overwrite-user-drift]';

function parseArgs(argv) {
  const flags = new Set();
  const selected = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--skill') {
      const name = argv[index + 1];
      if (!name || name.startsWith('--')) throw new Error('--skill requires a name');
      selected.push(name);
      index += 1;
      continue;
    }
    if (!['--check', '--sync', '--user', '--overwrite-project-drift', '--overwrite-user-drift'].includes(arg)) {
      throw new Error(`unknown option: ${arg}`);
    }
    if (flags.has(arg)) throw new Error(`duplicate option: ${arg}`);
    flags.add(arg);
  }

  const mode = flags.has('--sync') ? 'sync' : flags.has('--check') ? 'check' : null;
  if (!mode || (flags.has('--sync') && flags.has('--check'))) {
    throw new Error('choose exactly one of --check or --sync');
  }
  if (new Set(selected).size !== selected.length) throw new Error('duplicate skill selection');
  if (flags.has('--overwrite-user-drift') && (mode !== 'sync' || !flags.has('--user') || selected.length !== 1)) {
    throw new Error('--overwrite-user-drift requires --sync --user and exactly one --skill NAME');
  }
  if (flags.has('--overwrite-project-drift') && (mode !== 'sync' || selected.length !== 1)) {
    throw new Error('--overwrite-project-drift requires --sync and exactly one --skill NAME');
  }
  return {
    mode,
    includeUser: flags.has('--user'),
    overwriteProjectDrift: flags.has('--overwrite-project-drift'),
    overwriteUserDrift: flags.has('--overwrite-user-drift'),
    selected,
  };
}

function isWithin(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertNoSymlinkComponents(boundary, candidate) {
  const absoluteBoundary = resolve(boundary);
  const absoluteCandidate = resolve(candidate);
  let boundaryStat;
  try {
    boundaryStat = lstatSync(absoluteBoundary);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`missing destination boundary: ${absoluteBoundary}`);
    throw error;
  }
  if (boundaryStat.isSymbolicLink()) throw new Error(`refusing symlink path: ${absoluteBoundary}`);
  if (!boundaryStat.isDirectory()) throw new Error(`expected directory boundary: ${absoluteBoundary}`);
  if (!isWithin(absoluteBoundary, absoluteCandidate)) {
    throw new Error(`path escapes its root: ${absoluteCandidate}`);
  }

  const rel = relative(absoluteBoundary, absoluteCandidate);
  let current = absoluteBoundary;
  for (const component of rel.split(sep).filter(Boolean)) {
    current = join(current, component);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink path: ${current}`);
  }
}

function readRegularFile(boundary, path, label) {
  assertNoSymlinkComponents(boundary, path);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`missing ${label}: ${path}`);
    throw error;
  }
  if (!stat.isFile()) throw new Error(`expected a regular ${label}: ${path}`);
  return readFileSync(path);
}

function validateManifest(manifest) {
  if (
    manifest?.version !== 1 ||
    !manifest.groups ||
    typeof manifest.groups !== 'object' ||
    !Array.isArray(manifest.skills)
  ) {
    throw new Error(`${manifestPath}: expected version 1 with groups and skills`);
  }
  const seen = new Set();
  const allowedGroups = new Set(['shared', 'copilotNative', 'kiloOnly', 'codexOnly', 'codexKiloNative', 'retired']);
  for (const [group, destinations] of Object.entries(manifest.groups)) {
    if (!allowedGroups.has(group)) throw new Error(`${manifestPath}: unsupported group ${group}`);
    if (!destinations || !Array.isArray(destinations.project) || !Array.isArray(destinations.user)) {
      throw new Error(`${manifestPath}: group ${group} must define project and user roots`);
    }
    if (
      new Set(destinations.project).size !== destinations.project.length ||
      new Set(destinations.user).size !== destinations.user.length
    ) {
      throw new Error(`${manifestPath}: duplicate destination in group ${group}`);
    }
    for (const target of destinations.project) {
      if (!allowedProjectRoots.has(target)) throw new Error(`${manifestPath}: unsupported project root ${target}`);
    }
    for (const target of destinations.user) {
      if (!allowedUserRoots.has(target)) throw new Error(`${manifestPath}: unsupported user root ${target}`);
    }
  }
  for (const entry of manifest.skills) {
    if (!entry || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name ?? '')) {
      throw new Error(`${manifestPath}: invalid skill name`);
    }
    if (typeof entry.rationale !== 'string' || entry.rationale.trim().length === 0) {
      throw new Error(`${manifestPath}: ${entry.name} needs a non-empty host-group rationale`);
    }
    if (seen.has(entry.name)) throw new Error(`${manifestPath}: duplicate skill ${entry.name}`);
    seen.add(entry.name);
    if (!Object.hasOwn(manifest.groups, entry.group)) {
      throw new Error(`${manifestPath}: unknown group ${entry.group} for ${entry.name}`);
    }
    if (entry.assets !== undefined && !Array.isArray(entry.assets)) {
      throw new Error(`${manifestPath}: assets for ${entry.name} must be an array`);
    }
    for (const asset of entry.assets ?? []) {
      if (
        typeof asset !== 'string' ||
        asset.length === 0 ||
        asset === 'SKILL.md' ||
        asset.includes('\\') ||
        isAbsolute(asset) ||
        asset.split('/').some((part) => part === '' || part === '.' || part === '..')
      ) {
        throw new Error(`${manifestPath}: invalid asset path for ${entry.name}`);
      }
    }
    if (new Set(entry.assets ?? []).size !== (entry.assets ?? []).length) {
      throw new Error(`${manifestPath}: duplicate asset for ${entry.name}`);
    }
  }
  for (const group of allowedGroups) {
    if (!Object.hasOwn(manifest.groups, group)) throw new Error(`${manifestPath}: missing group ${group}`);
  }
  const retired = manifest.groups.retired;
  if (retired.project.length !== 0 || retired.user.length !== 0) {
    throw new Error(`${manifestPath}: retired skills must have no runtime destinations`);
  }

  const entries = new Map(manifest.skills.map((entry) => [entry.name, entry]));
  const sourceNames = [];
  for (const entry of readdirSync(join(root, '.skills'), { withFileTypes: true })) {
    if (!entry.name.endsWith('.md')) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`${join(root, '.skills', entry.name)}: canonical skill source must be a regular file`);
    }
    sourceNames.push(entry.name.slice(0, -'.md'.length));
  }
  sourceNames.sort();
  const manifestNames = [...entries.keys()].sort();
  if (sourceNames.join('\n') !== manifestNames.join('\n')) {
    const missing = sourceNames.filter((name) => !entries.has(name));
    const stale = manifestNames.filter((name) => !sourceNames.includes(name));
    throw new Error(
      `${manifestPath}: skill inventory mismatch; missing entries [${missing.join(', ')}], stale entries [${stale.join(', ')}]`
    );
  }

  for (const entry of manifest.skills) {
    const assetRoot = join(root, '.skills', entry.name);
    const actualAssets = discoverAssets(assetRoot, entry.name);
    const declaredAssets = [...(entry.assets ?? [])].sort();
    if (actualAssets.join('\n') !== declaredAssets.join('\n')) {
      throw new Error(
        `${manifestPath}: asset inventory mismatch for ${entry.name}; actual [${actualAssets.join(', ')}], declared [${declaredAssets.join(', ')}]`
      );
    }
  }
  return manifest;
}

function discoverAssets(directory, skillName) {
  let directoryStat;
  try {
    directoryStat = lstatSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (directoryStat.isSymbolicLink()) throw new Error(`${directory}: symlinks are not allowed in ${skillName} assets`);
  if (!directoryStat.isDirectory()) throw new Error(`${directory}: expected a directory of ${skillName} assets`);
  assertNoSymlinkComponents(root, directory);
  const assets = [];
  function visit(current, prefix) {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`${path}: symlinks are not allowed in ${skillName} assets`);
      if (entry.isDirectory()) {
        visit(path, prefix ? `${prefix}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        assets.push(prefix ? `${prefix}/${entry.name}` : entry.name);
      } else {
        throw new Error(`${path}: unsupported file type in ${skillName} assets`);
      }
    }
  }
  visit(directory, '');
  return assets.sort();
}

function sourceFiles(entry) {
  const skillFile = join(root, '.skills', `${entry.name}.md`);
  const skillBytes = readRegularFile(root, skillFile, 'canonical skill');
  const skillText = skillBytes.toString('utf8');
  const frontmatter = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const nameMatch = frontmatter?.[1].match(/^name:[ \t]*([a-z0-9-]+)[ \t]*$/m);
  const descriptionMatch = frontmatter?.[1].match(/^description:[ \t]*(\S.*)?$/m);
  if (nameMatch?.[1] !== entry.name) {
    throw new Error(`${skillFile}: frontmatter name must be ${entry.name}`);
  }
  if (!descriptionMatch?.[1]?.trim()) {
    throw new Error(`${skillFile}: frontmatter needs a non-empty description`);
  }

  return [
    { relativePath: 'SKILL.md', bytes: skillBytes },
    ...(entry.assets ?? []).map((asset) => ({
      relativePath: asset,
      bytes: readRegularFile(root, join(root, '.skills', entry.name, ...asset.split('/')), 'skill asset'),
    })),
  ];
}

function destinationPlan(entries, groups, includeUser, home) {
  const plan = [];
  for (const entry of entries) {
    const roots = [];
    const destinations = groups[entry.group];
    roots.push(...destinations.project.map((path) => ({ path: join(root, path), boundary: root, user: false })));
    if (includeUser) {
      roots.push(...destinations.user.map((path) => ({ path: join(home, path), boundary: home, user: true })));
    }
    if (roots.length === 0) continue;
    const files = sourceFiles(entry);
    for (const destination of roots) {
      for (const file of files) {
        const target = join(destination.path, entry.name, ...file.relativePath.split('/'));
        assertNoSymlinkComponents(destination.boundary, target);
        let targetStat;
        try {
          targetStat = lstatSync(target);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (targetStat && !targetStat.isFile()) {
          throw new Error(`refusing non-file skill target: ${target}`);
        }
        plan.push({ ...destination, name: entry.name, target, bytes: file.bytes });
      }
    }
  }
  return plan;
}

function unlistedBundleFiles(entries, groups, includeUser, home) {
  const issues = [];
  for (const entry of entries) {
    const destinations = groups[entry.group];
    const roots = [
      ...destinations.project.map((path) => ({ path: join(root, path), boundary: root })),
      ...(includeUser ? destinations.user.map((path) => ({ path: join(home, path), boundary: home })) : []),
    ];
    const expected = new Set(['SKILL.md', ...(entry.assets ?? [])]);
    for (const destination of roots) {
      const bundle = join(destination.path, entry.name);
      assertNoSymlinkComponents(destination.boundary, bundle);
      let stat;
      try {
        stat = lstatSync(bundle);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (!stat.isDirectory()) throw new Error(`expected a skill directory: ${bundle}`);
      const found = [];
      function visit(directory, prefix = '') {
        for (const item of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, item.name);
          const relativePath = prefix ? `${prefix}/${item.name}` : item.name;
          const childStat = lstatSync(path);
          if (childStat.isSymbolicLink()) throw new Error(`refusing symlink path: ${path}`);
          if (childStat.isDirectory()) visit(path, relativePath);
          else if (childStat.isFile()) found.push(relativePath);
          else throw new Error(`unsupported skill mirror file type: ${path}`);
        }
      }
      visit(bundle);
      for (const file of found.sort()) {
        if (!expected.has(file)) issues.push(`extra skill file preserved: ${join(bundle, ...file.split('/'))}`);
      }
    }
  }
  return issues;
}

function outOfPolicyCopies(entries, groups, includeUser, home) {
  const issues = [];
  for (const entry of entries) {
    const destinations = groups[entry.group];
    for (const destination of [
      ...[...allowedProjectRoots].map((path) => ({ path, boundary: root, user: false })),
      ...(includeUser ? [...allowedUserRoots].map((path) => ({ path, boundary: home, user: true })) : []),
    ]) {
      const expected = (destination.user ? destinations.user : destinations.project).includes(destination.path);
      if (expected) continue;
      const target = join(destination.boundary, destination.path, entry.name, 'SKILL.md');
      try {
        readRegularFile(destination.boundary, target, 'skill copy');
        issues.push(`out-of-policy copy preserved: ${target}`);
      } catch (error) {
        if (!String(error.message).startsWith('missing skill copy:')) issues.push(error.message);
      }
    }
  }
  return issues;
}

// Refuses a target that no longer holds what preflight read. A writer outside the sync
// lock can still land between this comparison and the rename.
function assertUnchanged({ boundary, target, observed }) {
  let current;
  try {
    current = readRegularFile(boundary, target, 'skill mirror');
  } catch (error) {
    if (!String(error.message).startsWith('missing skill mirror:')) throw error;
  }
  const unchanged = current && observed ? current.equals(observed) : current === observed;
  if (!unchanged) throw new Error(`skill mirror changed after preflight, preserved: ${target}`);
}

function writeAtomically(item) {
  const { target, boundary, bytes } = item;
  const parent = dirname(target);
  assertNoSymlinkComponents(boundary, parent);
  mkdirSync(parent, { recursive: true });
  assertNoSymlinkComponents(boundary, target);
  const temporary = join(parent, `.skill-sync-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o644 });
    assertUnchanged(item);
    renameSync(temporary, target);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

let activeLock = null;
try {
  const options = parseArgs(process.argv.slice(2));
  const lockPath = join(homedir(), '.ph-skill-sync.lock');
  const lock = await acquireOwnedLock(lockPath, {
    meta: { mode: options.mode, projectRoot: root },
    // A live sync is never displaced; a dead process can be recovered immediately.
    maxAgeMs: 0,
  });
  if (!lock.ok) {
    const holder = lock.holder;
    throw new Error(
      holder?.pid
        ? `another skill sync/check process (pid ${holder.pid}) holds ${lockPath}`
        : `another skill sync/check process is acquiring ${lockPath}`
    );
  }
  activeLock = lock;
  const manifest = validateManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const allEntries = manifest.skills;
  const knownNames = new Set(allEntries.map((entry) => entry.name));
  const unknown = options.selected.filter((name) => !knownNames.has(name));
  if (unknown.length) throw new Error(`unknown skill: ${unknown.join(', ')}`);
  const entries = options.selected.length
    ? allEntries.filter((entry) => options.selected.includes(entry.name))
    : allEntries.filter((entry) => {
        const destinations = manifest.groups[entry.group];
        return options.includeUser ? destinations.user.length > 0 : destinations.project.length > 0;
      });
  if (entries.length === 0) throw new Error('no skills selected');

  if (
    options.selected.length > 0 &&
    entries.every((entry) =>
      options.includeUser
        ? manifest.groups[entry.group].user.length === 0
        : manifest.groups[entry.group].project.length === 0
    )
  ) {
    const hasUserDestinations = entries.some((entry) => manifest.groups[entry.group].user.length > 0);
    const scope = options.includeUser ? 'user' : 'project';
    const nextStep = !options.includeUser && hasUserDestinations ? '; pass --user for user-scoped skills' : '';
    throw new Error(`${options.selected.join(', ')} has no ${scope} destinations${nextStep}`);
  }

  const plan = destinationPlan(entries, manifest.groups, options.includeUser, homedir());
  const errors = [];
  const extraFiles = unlistedBundleFiles(entries, manifest.groups, options.includeUser, homedir());
  const policyEntries = options.selected.length > 0 ? entries : allEntries;
  const policyIssues = outOfPolicyCopies(policyEntries, manifest.groups, options.includeUser, homedir());
  const writes = [];
  for (const item of plan) {
    let existing;
    try {
      existing = readRegularFile(item.boundary, item.target, 'skill mirror');
    } catch (error) {
      if (!String(error.message).startsWith('missing skill mirror:')) {
        errors.push(error.message);
        continue;
      }
    }
    item.observed = existing;
    if (existing?.equals(item.bytes)) continue;
    if (options.mode === 'check') {
      errors.push(`${existing ? 'content drift' : 'missing mirror'}: ${item.target}`);
      continue;
    }
    if (item.user && existing && !options.overwriteUserDrift) {
      errors.push(
        `user-skill drift preserved: ${item.target}; review it, then use --skill ${item.name} --overwrite-user-drift`
      );
      continue;
    }
    if (!item.user && existing && !options.overwriteProjectDrift) {
      errors.push(
        `project-skill drift preserved: ${item.target}; review it, then use --skill ${item.name} --overwrite-project-drift`
      );
      continue;
    }
    writes.push(item);
  }

  if (errors.length > 0 || (options.mode === 'check' && (policyIssues.length > 0 || extraFiles.length > 0))) {
    process.stderr.write(
      [...errors, ...(options.mode === 'check' ? [...policyIssues, ...extraFiles] : [])]
        .map((error) => `skills: ${error}`)
        .join('\n') + '\n'
    );
    process.exitCode = 1;
  } else if (options.mode === 'sync') {
    const written = [];
    let failure;
    try {
      // Matching targets are rechecked too, before the first write and after the last.
      for (const item of plan) assertUnchanged(item);
      for (const item of writes) {
        writeAtomically(item);
        written.push(item.target);
      }
      // A matching target may have been edited while the others were being written.
      for (const item of plan) assertUnchanged(writes.includes(item) ? { ...item, observed: item.bytes } : item);
    } catch (error) {
      failure = error;
    }
    const syncWarnings = [...policyIssues, ...extraFiles];
    if (syncWarnings.length > 0) {
      process.stderr.write(syncWarnings.map((issue) => `skills: ${issue}`).join('\n') + '\n');
    }
    if (failure) {
      const report = written.length
        ? [
            `partial sync: ${written.length} of ${writes.length} writes were already committed`,
            ...written.map((target) => `already written: ${target}`),
          ]
        : ['no mirrors were written'];
      process.stderr.write([failure.message, ...report].map((line) => `skills: ${line}`).join('\n') + '\n');
      process.exitCode = 1;
    } else {
      const userScope = options.includeUser ? ' including declared user roots' : '';
      process.stdout.write(`skills: synchronized ${writes.length} files across ${entries.length} skills${userScope}\n`);
    }
  } else {
    process.stdout.write(
      `skills: verified ${plan.length} files across ${entries.length} skills; no out-of-policy copies in checked roots\n`
    );
  }
} catch (error) {
  process.stderr.write(`skills: ${error.message}\n${usage}\n`);
  process.exitCode = 2;
} finally {
  if (activeLock) {
    try {
      await activeLock.release();
    } catch (error) {
      process.stderr.write(`skills: could not release skill sync lock: ${error.message}\n`);
      process.exitCode = 2;
    }
  }
}
