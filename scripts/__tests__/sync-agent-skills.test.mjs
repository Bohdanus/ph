import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../sync-agent-skills.mjs');
const OWNED_LOCK = resolve(dirname(fileURLToPath(import.meta.url)), '../lib/owned-lock.mjs');
const PROJECT_SHARED = ['.agents/skills'];
const PROJECT_COPILOT = ['.github/skills'];
const PROJECT_KILO = ['.kilo/skills'];
const USER_SHARED = ['.agents/skills'];
const USER_COPILOT = ['.copilot/skills'];
const USER_KILO = ['.kilo/skills'];
const fixtureRoots = new Set();

afterEach(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
  fixtureRoots.clear();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'shared-skill-sync-'));
  fixtureRoots.add(root);
  const home = join(root, 'home');
  const scripts = join(root, 'scripts');
  const source = join(root, '.skills');
  mkdirSync(scripts);
  mkdirSync(join(scripts, 'lib'));
  mkdirSync(home);
  mkdirSync(source);
  writeFileSync(join(scripts, 'sync-agent-skills.mjs'), readFileSync(SCRIPT));
  writeFileSync(join(scripts, 'lib', 'owned-lock.mjs'), readFileSync(OWNED_LOCK));
  writeFileSync(
    join(scripts, 'skill-sync-manifest.json'),
    JSON.stringify({
      version: 1,
      groups: {
        shared: { project: PROJECT_SHARED, user: USER_SHARED },
        copilotNative: { project: PROJECT_COPILOT, user: USER_COPILOT },
        kiloOnly: { project: PROJECT_KILO, user: USER_KILO },
        codexOnly: { project: [], user: ['.codex/skills'] },
        codexKiloNative: { project: PROJECT_KILO, user: ['.codex/skills', ...USER_KILO] },
        retired: { project: [], user: [] },
      },
      skills: [
        { name: 'sample-skill', group: 'shared', rationale: 'fixture', assets: ['scan.py'] },
        { name: 'copilot-chat-history', group: 'shared', rationale: 'fixture' },
        { name: 'copilot-subagent-launch', group: 'copilotNative', rationale: 'fixture' },
        { name: 'kilo-chat-history', group: 'shared', rationale: 'fixture' },
        { name: 'codex-chat-history', group: 'codexOnly', rationale: 'fixture' },
        { name: 'photoshop-tool-creation', group: 'codexKiloNative', rationale: 'fixture' },
      ],
    })
  );
  writeFileSync(join(source, 'sample-skill.md'), '---\nname: sample-skill\ndescription: test skill\n---\n\n# Sample\n');
  mkdirSync(join(source, 'sample-skill'));
  writeFileSync(join(source, 'sample-skill', 'scan.py'), 'print("fixture")\n');
  writeFileSync(
    join(source, 'codex-chat-history.md'),
    '---\nname: codex-chat-history\ndescription: codex only\n---\n\n# Codex\n'
  );
  writeFileSync(
    join(source, 'photoshop-tool-creation.md'),
    '---\nname: photoshop-tool-creation\ndescription: Codex and Kilo tool workflow\n---\n\n# Photoshop tools\n'
  );
  writeFileSync(
    join(source, 'copilot-chat-history.md'),
    '---\nname: copilot-chat-history\ndescription: shared chat history\n---\n\n# Copilot\n'
  );
  writeFileSync(
    join(source, 'copilot-subagent-launch.md'),
    '---\nname: copilot-subagent-launch\ndescription: Copilot only\n---\n\n# Copilot subagents\n'
  );
  writeFileSync(
    join(source, 'kilo-chat-history.md'),
    '---\nname: kilo-chat-history\ndescription: shared chat history\n---\n\n# Kilo\n'
  );
  return { root, home };
}

function run(project, args, { nodeArgs = [], env = {} } = {}) {
  return spawnSync(process.execPath, [...nodeArgs, join(project.root, 'scripts', 'sync-agent-skills.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: project.home, USERPROFILE: project.home, ...env },
  });
}

// Preloaded into the child: applies one outside edit right after the child's first `call`
// on a path containing `match`, so the edit lands at a fixed point between plan and write.
const LATE_EDIT = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname } from 'node:path';
const { call, match, path: edited, text, linkTo } = JSON.parse(process.env.SKILL_SYNC_LATE_EDIT);
const original = { ...fs };
let applied = false;
fs[call] = (path, ...rest) => {
  const result = original[call](path, ...rest);
  if (!applied && String(path).replaceAll('\\\\', '/').includes(match)) {
    applied = true;
    original.mkdirSync(dirname(edited), { recursive: true });
    if (linkTo) original.symlinkSync(linkTo, edited, 'junction');
    else original.writeFileSync(edited, text);
  }
  return result;
};
syncBuiltinESMExports();
`;

function runWithLateEdit(project, args, edit) {
  const preload = join(project.root, 'late-edit.mjs');
  writeFileSync(preload, LATE_EDIT);
  return run(project, args, {
    nodeArgs: ['--import', pathToFileURL(preload).href],
    env: { SKILL_SYNC_LATE_EDIT: JSON.stringify(edit) },
  });
}

function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

it('project sync copies shared bundles and keeps host-specific skills in their supported roots', () => {
  const project = fixture();
  const result = run(project, ['--sync']);

  assert.equal(result.status, 0, result.stderr);
  for (const root of PROJECT_SHARED) {
    assert.equal(
      readFileSync(join(project.root, root, 'sample-skill', 'SKILL.md'), 'utf8'),
      readFileSync(join(project.root, '.skills', 'sample-skill.md'), 'utf8')
    );
    assert.equal(
      readFileSync(join(project.root, root, 'sample-skill', 'scan.py'), 'utf8'),
      readFileSync(join(project.root, '.skills', 'sample-skill', 'scan.py'), 'utf8')
    );
  }
  for (const root of PROJECT_SHARED) {
    assert.equal(exists(join(project.root, root, 'copilot-chat-history', 'SKILL.md')), true);
    assert.equal(exists(join(project.root, root, 'kilo-chat-history', 'SKILL.md')), true);
  }
  for (const root of [...PROJECT_COPILOT, ...PROJECT_KILO]) {
    assert.equal(exists(join(project.root, root, 'copilot-chat-history', 'SKILL.md')), false);
    assert.equal(exists(join(project.root, root, 'kilo-chat-history', 'SKILL.md')), false);
    assert.equal(exists(join(project.root, root, 'sample-skill', 'SKILL.md')), false);
  }
  assert.equal(exists(join(project.root, '.github/skills/copilot-subagent-launch/SKILL.md')), true);
  assert.equal(exists(join(project.root, '.kilo/skills/copilot-subagent-launch/SKILL.md')), false);
  assert.equal(exists(join(project.root, '.kilo/skills/photoshop-tool-creation/SKILL.md')), true);
  assert.equal(exists(join(project.root, '.agents/skills/photoshop-tool-creation/SKILL.md')), false);
  assert.equal(exists(join(project.root, '.github/skills/photoshop-tool-creation/SKILL.md')), false);
  assert.equal(
    readFileSync(join(project.root, '.kilo/skills/photoshop-tool-creation/SKILL.md'), 'utf8'),
    readFileSync(join(project.root, '.skills/photoshop-tool-creation.md'), 'utf8')
  );
  for (const root of ['.agents/skills', '.github/skills', '.kilo/skills']) {
    assert.equal(exists(join(project.root, root, 'codex-chat-history', 'SKILL.md')), false);
  }
});

it('installs Codex and Kilo native personal copies from one canonical skill', () => {
  const project = fixture();
  const result = run(project, ['--sync', '--user']);

  assert.equal(result.status, 0, result.stderr);
  const canonical = readFileSync(join(project.root, '.skills', 'photoshop-tool-creation.md'));
  for (const root of ['.codex/skills', '.kilo/skills']) {
    assert.deepEqual(readFileSync(join(project.home, root, 'photoshop-tool-creation', 'SKILL.md')), canonical);
  }
  assert.equal(exists(join(project.root, '.agents/skills/photoshop-tool-creation/SKILL.md')), false);
  assert.equal(exists(join(project.root, '.github/skills/photoshop-tool-creation/SKILL.md')), false);
});

it('user drift aborts the entire sync before project mirrors change', () => {
  const project = fixture();
  const drift = join(project.home, '.agents', 'skills', 'sample-skill', 'SKILL.md');
  mkdirSync(dirname(drift), { recursive: true });
  writeFileSync(drift, 'operator-owned variation\n');

  const result = run(project, ['--sync', '--user']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /user-skill drift preserved/);
  assert.equal(readFileSync(drift, 'utf8'), 'operator-owned variation\n');
  for (const root of PROJECT_SHARED) {
    assert.equal(exists(join(project.root, root, 'sample-skill', 'SKILL.md')), false);
  }
});

it('refuses to overlap a sync or check owned by another live process', () => {
  const project = fixture();
  writeFileSync(
    join(project.home, '.ph-skill-sync.lock'),
    JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live-holder' })
  );

  const result = run(project, ['--sync']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /another skill sync\/check process/);
  for (const root of PROJECT_SHARED) {
    assert.equal(exists(join(project.root, root, 'sample-skill', 'SKILL.md')), false);
  }
});

it('project drift is preserved unless one skill is explicitly selected for overwrite', () => {
  const project = fixture();
  const drift = join(project.root, '.agents', 'skills', 'sample-skill', 'SKILL.md');
  mkdirSync(dirname(drift), { recursive: true });
  writeFileSync(drift, 'operator-owned project variation\n');

  const blocked = run(project, ['--sync']);

  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /project-skill drift preserved/);
  assert.equal(readFileSync(drift, 'utf8'), 'operator-owned project variation\n');
  assert.equal(exists(join(project.root, '.agents/skills/kilo-chat-history/SKILL.md')), false);

  const broadOverride = run(project, ['--sync', '--overwrite-project-drift']);
  assert.equal(broadOverride.status, 2);
  assert.match(broadOverride.stderr, /exactly one --skill NAME/);
  assert.equal(readFileSync(drift, 'utf8'), 'operator-owned project variation\n');

  const selected = run(project, ['--sync', '--skill', 'sample-skill', '--overwrite-project-drift']);

  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(readFileSync(drift, 'utf8'), readFileSync(join(project.root, '.skills', 'sample-skill.md'), 'utf8'));
});

it('one-skill override updates only the selected bundle across declared roots', () => {
  const project = fixture();
  for (const root of USER_SHARED) {
    const target = join(project.home, root, 'sample-skill', 'SKILL.md');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'old user copy\n');
  }
  const unrelated = join(project.home, '.copilot', 'skills', 'codex-chat-history', 'SKILL.md');
  mkdirSync(dirname(unrelated), { recursive: true });
  writeFileSync(unrelated, 'keep this separate\n');

  const result = run(project, ['--sync', '--user', '--skill', 'sample-skill', '--overwrite-user-drift']);

  assert.equal(result.status, 0, result.stderr);
  for (const root of PROJECT_SHARED) {
    assert.equal(
      readFileSync(join(project.root, root, 'sample-skill', 'SKILL.md'), 'utf8'),
      readFileSync(join(project.root, '.skills', 'sample-skill.md'), 'utf8')
    );
  }
  for (const root of USER_SHARED) {
    assert.equal(
      readFileSync(join(project.home, root, 'sample-skill', 'SKILL.md'), 'utf8'),
      readFileSync(join(project.root, '.skills', 'sample-skill.md'), 'utf8')
    );
  }
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep this separate\n');
});

it('Codex-only skill sync requires user scope and writes only the Codex root', () => {
  const project = fixture();
  const withoutUser = run(project, ['--sync', '--skill', 'codex-chat-history']);
  assert.equal(withoutUser.status, 2);
  assert.match(withoutUser.stderr, /pass --user/);

  const result = run(project, ['--sync', '--user', '--skill', 'codex-chat-history']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(join(project.home, '.codex/skills/codex-chat-history/SKILL.md'), 'utf8'),
    readFileSync(join(project.root, '.skills/codex-chat-history.md'), 'utf8')
  );
  for (const root of PROJECT_SHARED) {
    assert.equal(exists(join(project.root, root, 'codex-chat-history', 'SKILL.md')), false);
  }
  for (const root of ['.agents/skills', '.copilot/skills', '.kilo/skills']) {
    assert.equal(exists(join(project.home, root, 'codex-chat-history', 'SKILL.md')), false);
  }
});

it('Copilot history skills share one copy across all three hosts', () => {
  const project = fixture();
  const result = run(project, ['--sync', '--user', '--skill', 'copilot-chat-history']);

  assert.equal(result.status, 0, result.stderr);
  for (const root of PROJECT_SHARED) {
    assert.equal(exists(join(project.root, root, 'copilot-chat-history', 'SKILL.md')), true);
  }
  for (const root of USER_SHARED) {
    assert.equal(exists(join(project.home, root, 'copilot-chat-history', 'SKILL.md')), true);
  }
  assert.equal(exists(join(project.root, '.github/skills/copilot-chat-history/SKILL.md')), false);
  assert.equal(exists(join(project.root, '.kilo/skills/copilot-chat-history/SKILL.md')), false);
  assert.equal(exists(join(project.home, '.copilot/skills/copilot-chat-history/SKILL.md')), false);
  assert.equal(exists(join(project.home, '.kilo/skills/copilot-chat-history/SKILL.md')), false);
});

it('Copilot-native skills use Copilot roots only and never duplicate their name in shared roots', () => {
  const project = fixture();
  const result = run(project, ['--sync', '--user', '--skill', 'copilot-subagent-launch']);

  assert.equal(result.status, 0, result.stderr);
  for (const root of PROJECT_COPILOT) {
    assert.equal(exists(join(project.root, root, 'copilot-subagent-launch', 'SKILL.md')), true);
  }
  for (const root of USER_COPILOT) {
    assert.equal(exists(join(project.home, root, 'copilot-subagent-launch', 'SKILL.md')), true);
  }
  assert.equal(exists(join(project.root, '.agents/skills/copilot-subagent-launch/SKILL.md')), false);
  assert.equal(exists(join(project.root, '.kilo/skills/copilot-subagent-launch/SKILL.md')), false);
  assert.equal(exists(join(project.home, '.agents/skills/copilot-subagent-launch/SKILL.md')), false);
  assert.equal(exists(join(project.home, '.kilo/skills/copilot-subagent-launch/SKILL.md')), false);
});

it.skipIf(process.platform === 'win32')('sync refuses symlink destinations', () => {
  const project = fixture();
  const outside = join(project.root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(project.root, '.agents'));

  const result = run(project, ['--sync']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /refusing symlink path/);
  assert.equal(exists(join(outside, 'skills', 'sample-skill', 'SKILL.md')), false);
});

it.skipIf(process.platform === 'win32')(
  'sync refuses a dangling symlink before creating directories through it',
  () => {
    const project = fixture();
    const outside = join(project.root, 'outside-not-created');
    symlinkSync(outside, join(project.root, '.agents'));

    const result = run(project, ['--sync']);

    assert.equal(result.status, 2);
    assert.match(result.stderr, /refusing symlink path/);
    assert.equal(exists(join(outside, 'skills', 'sample-skill', 'SKILL.md')), false);
  }
);

it.skipIf(process.platform === 'win32')('sync refuses a symlinked user boundary before writing outside it', () => {
  const project = fixture();
  const outside = join(project.root, 'outside-user-home');
  mkdirSync(outside);
  rmSync(project.home, { recursive: true, force: true });
  symlinkSync(outside, project.home);

  const result = run(project, ['--sync', '--user']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /refusing symlink path/);
  assert.equal(exists(join(outside, '.agents', 'skills', 'sample-skill', 'SKILL.md')), false);
});

it('check reports extra files in a managed bundle and sync preserves them', () => {
  const project = fixture();
  const initial = run(project, ['--sync']);
  assert.equal(initial.status, 0, initial.stderr);

  const extra = join(project.root, '.agents', 'skills', 'sample-skill', 'local-notes.txt');
  writeFileSync(extra, 'operator-owned local notes\n');
  const check = run(project, ['--check']);

  assert.equal(check.status, 1);
  assert.match(check.stderr, /extra skill file preserved/);
  const sync = run(project, ['--sync']);

  assert.equal(sync.status, 0, sync.stderr);
  assert.match(sync.stderr, /extra skill file preserved/);
  assert.equal(readFileSync(extra, 'utf8'), 'operator-owned local notes\n');
});

it('check reports but sync preserves a known skill copy in a forbidden host root', () => {
  const project = fixture();
  const wrongRoot = join(project.root, '.kilo', 'skills', 'codex-chat-history', 'SKILL.md');
  mkdirSync(dirname(wrongRoot), { recursive: true });
  writeFileSync(wrongRoot, 'existing copy; do not delete automatically\n');

  const check = run(project, ['--check', '--user', '--skill', 'codex-chat-history']);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /out-of-policy copy preserved/);

  const sync = run(project, ['--sync', '--user', '--skill', 'codex-chat-history']);
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(readFileSync(wrongRoot, 'utf8'), 'existing copy; do not delete automatically\n');
  assert.equal(exists(join(project.home, '.codex/skills/codex-chat-history/SKILL.md')), true);
});

it('manifest validation fails when a canonical skill is omitted', () => {
  const project = fixture();
  writeFileSync(
    join(project.root, '.skills', 'unlisted-skill.md'),
    '---\nname: unlisted-skill\ndescription: not yet classified\n---\n'
  );

  const result = run(project, ['--check']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /skill inventory mismatch/);
  assert.match(result.stderr, /unlisted-skill/);
});

it('manifest validation requires an explicit host-group rationale', () => {
  const project = fixture();
  const manifestPath = join(project.root, 'scripts', 'skill-sync-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  delete manifest.skills[0].rationale;
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const result = run(project, ['--check']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /needs a non-empty host-group rationale/);
});

it.skipIf(process.platform === 'win32')('manifest validation rejects a symlinked canonical skill source', () => {
  const project = fixture();
  const source = join(project.root, '.skills', 'sample-skill.md');
  const outside = join(project.root, 'outside-skill.md');
  writeFileSync(outside, readFileSync(source));
  rmSync(source);
  symlinkSync(outside, source);

  const result = run(project, ['--check']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /canonical skill source must be a regular file/);
});

it('manifest validation requires every supporting asset to be declared', () => {
  const project = fixture();
  writeFileSync(join(project.root, '.skills', 'sample-skill', 'new-helper.mjs'), 'export {}\n');

  const result = run(project, ['--check']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /asset inventory mismatch for sample-skill/);
  assert.match(result.stderr, /new-helper.mjs/);
});

it.skipIf(process.platform === 'win32')('manifest validation rejects dangling symlinked supporting assets', () => {
  const project = fixture();
  symlinkSync(join(project.root, 'missing-helper.py'), join(project.root, '.skills', 'sample-skill', 'missing.py'));

  const result = run(project, ['--check']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /symlinks are not allowed in sample-skill assets/);
});

it('manifest validation rejects an asset that collides with the skill entrypoint', () => {
  const project = fixture();
  const manifestPath = join(project.root, 'scripts', 'skill-sync-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.skills.find((entry) => entry.name === 'sample-skill').assets.push('SKILL.md');
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const result = run(project, ['--check']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /invalid asset path for sample-skill/);
});

// The last target preflight reads in a full project sync; reading it marks the plan complete.
const LAST_PLANNED = '.kilo/skills/photoshop-tool-creation/SKILL.md';

it.each([
  ['a new target appears', '.agents/skills/kilo-chat-history/SKILL.md'],
  ['a matching target is edited', LAST_PLANNED],
])('writes nothing when %s after preflight', (_label, relativePath) => {
  const project = fixture();
  put(join(project.root, LAST_PLANNED), readFileSync(join(project.root, '.skills', 'photoshop-tool-creation.md')));
  const edited = join(project.root, relativePath);

  const result = runWithLateEdit(project, ['--sync'], {
    call: 'readFileSync',
    match: `/${LAST_PLANNED}`,
    path: edited,
    text: 'late outside edit\n',
  });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changed after preflight, preserved/);
  assert.match(result.stderr, /no mirrors were written/);
  assert.doesNotMatch(result.stdout, /synchronized/);
  assert.equal(readFileSync(edited, 'utf8'), 'late outside edit\n');
  assert.equal(exists(join(project.root, '.agents/skills/sample-skill/SKILL.md')), false);
});

it('claims no success when a matching target is edited while the others are written', () => {
  const project = fixture();
  put(join(project.root, LAST_PLANNED), readFileSync(join(project.root, '.skills', 'photoshop-tool-creation.md')));
  const edited = join(project.root, LAST_PLANNED);

  const result = runWithLateEdit(project, ['--sync'], {
    call: 'renameSync',
    match: '.skill-sync-',
    path: edited,
    text: 'late outside edit\n',
  });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changed after preflight, preserved/);
  assert.match(result.stderr, /partial sync/);
  assert.doesNotMatch(result.stdout, /synchronized/);
  assert.equal(readFileSync(edited, 'utf8'), 'late outside edit\n');
});

it('writes nothing when a later target directory becomes a symlink after preflight', () => {
  const project = fixture();
  put(join(project.root, LAST_PLANNED), readFileSync(join(project.root, '.skills', 'photoshop-tool-creation.md')));
  const outside = join(project.root, 'outside');
  mkdirSync(outside);

  const result = runWithLateEdit(project, ['--sync'], {
    call: 'readFileSync',
    match: `/${LAST_PLANNED}`,
    path: join(project.root, '.agents/skills/kilo-chat-history'),
    linkTo: outside,
  });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /refusing symlink path/);
  assert.match(result.stderr, /no mirrors were written/);
  assert.equal(readdirSync(outside).join(), '');
  assert.equal(exists(join(project.root, '.agents/skills/sample-skill/SKILL.md')), false);
});

it('stops at a target that appears before its replacement and reports the writes already made', () => {
  const project = fixture();
  put(join(project.root, '.agents/skills/sample-skill/local-notes.txt'), 'operator notes\n');
  const bundle = join(project.root, '.agents/skills/copilot-chat-history');

  const result = runWithLateEdit(project, ['--sync'], {
    call: 'writeFileSync',
    match: '/.agents/skills/copilot-chat-history/.skill-sync-',
    path: join(bundle, 'SKILL.md'),
    text: 'late outside edit\n',
  });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changed after preflight, preserved/);
  assert.match(result.stderr, /partial sync: 2 of 6 writes were already committed/);
  assert.match(result.stderr, /already written: .*scan\.py/);
  assert.match(result.stderr, /extra skill file preserved/);
  assert.doesNotMatch(result.stdout, /synchronized/);
  assert.equal(readFileSync(join(bundle, 'SKILL.md'), 'utf8'), 'late outside edit\n');
  assert.equal(readdirSync(bundle).join(), 'SKILL.md');
  assert.equal(exists(join(project.root, '.agents/skills/sample-skill/SKILL.md')), true);
  assert.equal(exists(join(project.root, '.agents/skills/kilo-chat-history/SKILL.md')), false);
});

it('overwrite permission covers only the drift that preflight read', () => {
  const project = fixture();
  const target = join(project.root, '.agents/skills/sample-skill/SKILL.md');
  put(target, 'reviewed drift\n');

  const result = runWithLateEdit(project, ['--sync', '--skill', 'sample-skill', '--overwrite-project-drift'], {
    call: 'writeFileSync',
    match: '/.agents/skills/sample-skill/.skill-sync-',
    path: target,
    text: 'newer unreviewed edit\n',
  });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changed after preflight, preserved/);
  assert.match(result.stderr, /no mirrors were written/);
  assert.equal(readFileSync(target, 'utf8'), 'newer unreviewed edit\n');
});

function exists(path) {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
