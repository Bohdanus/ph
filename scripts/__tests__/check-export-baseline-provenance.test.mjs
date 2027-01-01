import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BASELINE_FILES,
  PIN_FILE,
  PLATFORMS,
  PROVENANCE_PATH,
  SNAPSHOT_DIR,
  evaluateExportBaselineProvenance,
  gitEnv,
  parsePin,
  run,
} from '../check-export-baseline-provenance.mjs';

// The real-Git cases spawn a few dozen short `git` children; this is the declared budget the suite-budgets guard requires.
vi.setConfig({ testTimeout: 30_000 });

const OLD = '156.0.8078.80';
const NEW = '158.0.1.2';
const SRC = 'a'.repeat(40);
const WF = 'b'.repeat(40);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bytesFor = (platform, name) => Buffer.from(`png:${platform}:${name}`);
const text = (result) => result.problems.map((problem) => problem.message).join('\n');

function validProvenance() {
  const captures = {};
  for (const platform of PLATFORMS) {
    captures[platform] = {
      browserVersion: NEW,
      sourceSha: SRC,
      workflowSha: WF,
      runId: 123456,
      runAttempt: 1,
      files: Object.fromEntries(BASELINE_FILES.map((name) => [name, sha256(bytesFor(platform, name))])),
    };
  }
  return { schema: 1, oldPin: OLD, newPin: NEW, captures };
}

/** Facts for a healthy bump; each test breaks exactly one thing. */
function facts(overrides = {}) {
  return {
    baseAvailable: true,
    basePin: OLD,
    headPin: NEW,
    headSha: 'c'.repeat(40),
    firstPin: OLD,
    baselinesChangedSinceFirstPin: true,
    provenance: validProvenance(),
    readBaseline: bytesFor,
    isAncestor: () => true,
    pinAt: () => NEW,
    changedPathsSince: () => [`${SNAPSHOT_DIR}/linux/drawing.png.png`, PROVENANCE_PATH],
    ...overrides,
  };
}

const verdict = (overrides) => evaluateExportBaselineProvenance(facts(overrides));

describe('parsePin', () => {
  it('reads exactly one well-formed declaration', () => {
    expect(parsePin(`export const CHROME_FOR_TESTING_VERSION = '${OLD}';\n`)).toBe(OLD);
  });

  it.each([
    ['no declaration', 'const x = 1;'],
    [
      'two declarations',
      `export const CHROME_FOR_TESTING_VERSION = '${OLD}';\nexport const CHROME_FOR_TESTING_VERSION = '${NEW}';\n`,
    ],
    ['a three-part version', "export const CHROME_FOR_TESTING_VERSION = '156.0.8078';"],
    ['an expression', "export const CHROME_FOR_TESTING_VERSION = process.env.V ?? '156.0.8078.80';"],
    ['a commented-out line', `// export const CHROME_FOR_TESTING_VERSION = '${OLD}';`],
  ])('treats %s as ambiguous', (_label, source) => {
    expect(parsePin(source)).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(parsePin(null)).toBeNull();
  });
});

describe('evaluateExportBaselineProvenance', () => {
  it('is inactive with no record while the pin is the first pin and the baselines are unchanged (legacy)', () => {
    expect(verdict({ headPin: OLD, provenance: undefined, baselinesChangedSinceFirstPin: false })).toEqual({
      status: 'inactive',
      problems: [],
    });
  });

  it('decides the no-record case without the push base', () => {
    const legacy = { headPin: OLD, provenance: undefined, baselinesChangedSinceFirstPin: false };
    expect(verdict({ ...legacy, baseAvailable: false, basePin: null }).status).toBe('inactive');
    expect(verdict({ provenance: undefined, baseAvailable: false, basePin: null }).status).toBe('fail');
  });

  it('fails with no record whenever the pin differs from the first pin, whatever the push touched', () => {
    const r = verdict({ basePin: NEW, provenance: undefined, baselinesChangedSinceFirstPin: false });
    expect(r.status).toBe('fail');
    expect(text(r)).toContain(`the pin changed from ${OLD} to ${NEW}`);
  });

  it('fails with no record when baselines changed under the first pin', () => {
    const r = verdict({ basePin: OLD, headPin: OLD, provenance: undefined, baselinesChangedSinceFirstPin: true });
    expect(r.status).toBe('fail');
    expect(text(r)).toContain(`export baselines changed since pin ${OLD}`);
  });

  it.each([
    ['the first pin', { firstPin: null }],
    ['the baseline comparison', { headPin: OLD, baselinesChangedSinceFirstPin: null }],
  ])('does not certify when %s cannot be determined', (_label, overrides) => {
    expect(verdict({ provenance: undefined, ...overrides }).status).toBe('unverified');
  });

  it('always verifies an existing record, even when nothing changed in the push', () => {
    const p = validProvenance();
    p.captures.linux.files['drawing.gif.png'] = '0'.repeat(64);
    const r = verdict({ basePin: NEW, provenance: p });
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('does not match the recorded digest');
  });

  it('passes an unchanged pin with a valid record whose oldPin is from the earlier bump', () => {
    expect(verdict({ basePin: NEW })).toEqual({ status: 'pass', problems: [] });
  });

  it('fails a malformed oldPin when the bump landed in an earlier push', () => {
    const p = validProvenance();
    p.oldPin = 'latest';
    expect(text(verdict({ basePin: NEW, provenance: p }))).toContain('oldPin');
  });

  it('passes a bump with valid receipts for all three platforms and seven files each', () => {
    expect(verdict()).toEqual({ status: 'pass', problems: [] });
  });

  it.each([
    ['unavailable', { baseAvailable: false, basePin: null }],
    ['unreadable', { basePin: null }],
  ])('verifies a record from the tested commit alone when the base pin is %s (oldPin shape only)', (_l, o) => {
    expect(verdict(o)).toEqual({ status: 'pass', problems: [] });
    const p = validProvenance();
    p.oldPin = 'latest';
    expect(verdict({ ...o, provenance: p }).status).toBe('fail');
  });

  it('stays failing on a later push when the record names a different pin', () => {
    const p = validProvenance();
    p.newPin = OLD;
    expect(verdict({ basePin: NEW, provenance: p }).status).toBe('fail');
  });

  it('does not certify an unreadable or ambiguous pin at the tested commit', () => {
    expect(verdict({ headPin: null }).status).toBe('unverified');
  });

  it('fails a bump with no provenance record', () => {
    expect(verdict({ provenance: undefined })).toMatchObject({ status: 'fail' });
  });

  it.each([null, 'text', [], 7])('fails a provenance file that is not an object (%j)', (provenance) => {
    expect(verdict({ provenance }).status).toBe('fail');
  });

  const mutate = (change) => {
    const p = validProvenance();
    change(p);
    return p;
  };

  it.each([
    ['wrong schema', (p) => (p.schema = 2), 'schema'],
    ['stale oldPin from an earlier bump', (p) => (p.oldPin = '155.0.0.1'), 'oldPin'],
    ['wrong newPin', (p) => (p.newPin = '159.0.0.0'), 'newPin'],
    ['a missing platform', (p) => delete p.captures.win32, 'captures must be exactly'],
    ['an extra platform', (p) => (p.captures.freebsd = p.captures.linux), 'captures must be exactly'],
    ['no captures object', (p) => delete p.captures, 'no captures'],
    ['a wrong browser version', (p) => (p.captures.darwin.browserVersion = OLD), 'darwin: browserVersion'],
    ['a short source SHA', (p) => (p.captures.linux.sourceSha = 'abc123'), 'sourceSha'],
    ['an uppercase source SHA', (p) => (p.captures.linux.sourceSha = 'A'.repeat(40)), 'sourceSha'],
    ['a zero run id', (p) => (p.captures.linux.runId = 0), 'runId'],
    ['a string run attempt', (p) => (p.captures.linux.runAttempt = '1'), 'runAttempt'],
    ['a missing format', (p) => delete p.captures.win32.files['drawing.avif.png'], 'files must be exactly'],
    ['an extra format', (p) => (p.captures.win32.files['drawing.tiff.png'] = 'f'.repeat(64)), 'files must be exactly'],
    ['a non-hex digest', (p) => (p.captures.win32.files['drawing.gif.png'] = 'zz'), 'digest must be lowercase'],
    [
      'a wrong digest',
      (p) => (p.captures.win32.files['drawing.gif.png'] = '0'.repeat(64)),
      'does not match the recorded digest',
    ],
  ])('fails %s', (_label, change, expected) => {
    const r = verdict({ provenance: mutate(change) });
    expect(r.status).toBe('fail');
    expect(text(r)).toContain(expected);
  });

  it('fails when a tracked PNG is missing', () => {
    const r = verdict({
      readBaseline: (platform, name) =>
        platform === 'linux' && name === 'drawing.png.png' ? null : bytesFor(platform, name),
    });
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('linux/drawing.png.png: tracked PNG is missing');
  });

  it('fails when the tracked bytes changed after the receipt was written (metadata-only edit is not evidence)', () => {
    const r = verdict({ readBaseline: (platform, name) => Buffer.from(`edited:${platform}:${name}`) });
    expect(r.status).toBe('fail');
  });

  it('fails when the captured source is not an ancestor of the tested commit', () => {
    expect(text(verdict({ isAncestor: () => false }))).toContain('not an ancestor');
  });

  it('fails when the captured source still carries the old pin (capture predates the bump)', () => {
    const r = verdict({ pinAt: () => OLD });
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('captured source carries pin');
  });

  it('fails when anything except baselines and provenance changed after the captured source', () => {
    const r = verdict({ changedPathsSince: () => ['src/App.tsx', PROVENANCE_PATH] });
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('src/App.tsx');
  });

  it('is unverified, not passing, when ancestry cannot be determined', () => {
    expect(verdict({ isAncestor: () => null }).status).toBe('unverified');
  });

  it('is unverified when the post-capture changes cannot be listed', () => {
    expect(verdict({ changedPathsSince: () => null }).status).toBe('unverified');
  });

  it('a real defect alongside an unverifiable fact is a failure, not unverified', () => {
    const p = validProvenance();
    p.captures.linux.files['drawing.gif.png'] = '0'.repeat(64);
    expect(verdict({ provenance: p, isAncestor: () => null }).status).toBe('fail');
  });

  it('classifies problems by kind, so a crafted value containing "could not" stays a failure', () => {
    const p = validProvenance();
    for (const platform of PLATFORMS) p.captures[platform].browserVersion = 'could not';
    const r = verdict({ provenance: p, isAncestor: () => null });
    expect(r.status).toBe('fail');
    expect(r.problems.filter((problem) => problem.kind === 'fail')).toHaveLength(PLATFORMS.length);
    expect(r.problems.filter((problem) => problem.kind === 'unverified')).toHaveLength(PLATFORMS.length);
  });

  it('marks every problem with a kind', () => {
    const r = verdict({ isAncestor: () => null });
    expect(r.status).toBe('unverified');
    expect(r.problems.every((problem) => problem.kind === 'unverified' && typeof problem.message === 'string')).toBe(
      true
    );
  });
});

describe('gitEnv', () => {
  it('drops every GIT_* variable, whatever its name or case, disables replace objects and ignores user config', () => {
    const env = gitEnv({
      PATH: '/bin',
      HOME: '/home/t',
      GIT_DIR: '/decoy',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.worktree',
      GIT_CONFIG_VALUE_0: '/decoy',
      GIT_CONFIG_PARAMETERS: "'core.bare'='true'",
      GIT_REPLACE_REF_BASE: 'refs/decoy/',
      GIT_NO_REPLACE_OBJECTS: '0',
      git_dir: '/decoy-lowercase',
      GIT_SOMETHING_FUTURE: 'x',
    });
    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/home/t',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    });
  });
});

describe('run: event restriction and real Git', () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const g = (root, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: root,
        encoding: 'utf8',
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      }
    ).trim();

  function repo() {
    const root = mkdtempSync(join(tmpdir(), 'provenance-'));
    roots.push(root);
    g(root, 'init', '-q', '-b', 'main');
    return root;
  }
  const put = (root, rel, content) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  const pinFile = (version) => `export const CHROME_FOR_TESTING_VERSION = '${version}';\n`;
  const commit = (root, message) => {
    g(root, 'add', '-A');
    g(root, 'commit', '-q', '-m', message);
    return g(root, 'rev-parse', 'HEAD');
  };

  function writeReceipts(root, sourceSha) {
    const captures = {};
    for (const platform of PLATFORMS) {
      const files = {};
      for (const name of BASELINE_FILES) {
        const bytes = bytesFor(platform, name);
        put(root, `${SNAPSHOT_DIR}/${platform}/${name}`, bytes);
        files[name] = sha256(bytes);
      }
      captures[platform] = { browserVersion: NEW, sourceSha, workflowSha: WF, runId: 9, runAttempt: 1, files };
    }
    put(root, PROVENANCE_PATH, JSON.stringify({ schema: 1, oldPin: OLD, newPin: NEW, captures }));
  }

  it('skips every event except push, so pull_request and dispatch runs are untouched', () => {
    for (const event of ['pull_request', 'repository_dispatch', 'workflow_dispatch', undefined]) {
      const r = run(['--base', 'a'.repeat(40)], event ? { GITHUB_EVENT_NAME: event } : {}, '/nonexistent');
      expect(r.status).toBe('skipped');
    }
  });

  it('passes a pin bump whose source commit carries the new pin and whose later commit adds only baselines and receipts', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    commit(root, 'recapture baselines');
    expect(run(['--event', 'push', '--base', base], {}, root)).toEqual({ status: 'pass', problems: [] });
  });

  it('reports a shallow clone as unverified instead of passing a bump with changed baselines', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    put(root, `${SNAPSHOT_DIR}/${PLATFORMS[0]}/${BASELINE_FILES[0]}`, 'changed');
    commit(root, 'bump pin and recapture without a record');
    expect(run(['--event', 'push', '--base', '0'.repeat(40)], {}, root).status).toBe('fail');
    const shallow = mkdtempSync(join(tmpdir(), 'provenance-'));
    roots.push(shallow);
    g(shallow, 'clone', '-q', '--depth', '1', `file://${root}`, '.');
    const r = run(['--event', 'push', '--base', '0'.repeat(40)], {}, shallow);
    expect(r.status).toBe('unverified');
    expect(text(r)).toContain('shallow clone');
  });

  it('is inactive for a push that does not touch the pin and has no provenance', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, 'README.md', 'x');
    commit(root, 'unrelated');
    expect(run(['--event', 'push', '--base', base], {}, root).status).toBe('inactive');
  });

  it('fails a bump pushed with no receipts', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    commit(root, 'bump pin');
    expect(run(['--event', 'push', '--base', base], {}, root).status).toBe('fail');
  });

  it('fails when a source file changed between the captured source and the tested commit', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    put(root, 'src/changed-after-capture.ts', 'export {};\n');
    writeReceipts(root, source);
    commit(root, 'recapture and an unrelated source edit');
    const r = run(['--event', 'push', '--base', base], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('src/changed-after-capture.ts');
  });

  it('refuses a symlinked baseline as missing rather than following it', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    const target = join(root, SNAPSHOT_DIR, 'linux', 'drawing.gif.png');
    rmSync(target);
    put(root, 'elsewhere.png', bytesFor('linux', 'drawing.gif.png'));
    symlinkSync(join(root, 'elsewhere.png'), target);
    commit(root, 'recapture with a symlink');
    const r = run(['--event', 'push', '--base', base], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('linux/drawing.gif.png: tracked PNG is missing');
  });

  /** Base on the old pin, a reviewed bump, then a commit with baselines and receipts for it. */
  function landedBump() {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    const landed = commit(root, 'recapture baselines');
    return { root, base, source, landed };
  }

  it('fails a garbage provenance.json added in a later push that leaves the pin unchanged', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(NEW));
    const base = commit(root, 'pin already bumped');
    put(root, PROVENANCE_PATH, '{ this is not json');
    commit(root, 'add garbage provenance');
    const r = run(['--event', 'push', '--base', base], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('not a regular file holding a JSON object');
  });

  it('fails baselines added in a later push with an unchanged pin and no provenance', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(NEW));
    const base = commit(root, 'pin already bumped');
    put(root, `${SNAPSHOT_DIR}/linux/drawing.png.png`, bytesFor('linux', 'drawing.png.png'));
    commit(root, 'add a baseline');
    const r = run(['--event', 'push', '--base', base], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('is missing');
  });

  it('passes receipts and baselines pushed after the bump commit already landed (pin unchanged in this push)', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    commit(root, 'recapture baselines');
    expect(run(['--event', 'push', '--base', source], {}, root)).toEqual({ status: 'pass', problems: [] });
  });

  it('keeps verifying a record that claims the current pin on later unrelated pushes', () => {
    const { root, landed } = landedBump();
    put(root, 'src/later.ts', 'export {};\n');
    commit(root, 'later unrelated work');
    expect(run(['--event', 'push', '--base', landed], {}, root)).toEqual({ status: 'pass', problems: [] });
  });

  it('fails a later push that edits a baseline without new receipts', () => {
    const { root, landed } = landedBump();
    put(root, `${SNAPSHOT_DIR}/win32/drawing.bmp.png`, Buffer.from('edited later'));
    commit(root, 'edit a baseline');
    const r = run(['--event', 'push', '--base', landed], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('win32/drawing.bmp.png: tracked PNG does not match the recorded digest');
  });

  it('stays failing after a bump without receipts when a later unrelated push leaves the pin unchanged', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    for (const platform of PLATFORMS) {
      for (const name of BASELINE_FILES) put(root, `${SNAPSHOT_DIR}/${platform}/${name}`, bytesFor(platform, name));
    }
    const base = commit(root, 'baselines on the old pin');
    put(root, PIN_FILE, pinFile(NEW));
    const p1 = commit(root, 'P1: bump with no receipts');
    expect(run(['--event', 'push', '--base', base], {}, root).status).toBe('fail');
    put(root, 'README.md', 'x');
    commit(root, 'P2: unrelated');
    const r = run(['--event', 'push', '--base', p1], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain(`the pin changed from ${OLD} to ${NEW}`);
  });

  /** Old-pin baselines committed with the pin file; returns the repo root. */
  function legacyRepo() {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    for (const platform of PLATFORMS) {
      for (const name of BASELINE_FILES) put(root, `${SNAPSHOT_DIR}/${platform}/${name}`, bytesFor(platform, name));
    }
    commit(root, 'baselines on the old pin');
    return root;
  }
  const unrelatedPush = (root) => {
    const base = g(root, 'rev-parse', 'HEAD');
    put(root, 'README.md', String(Math.random()));
    commit(root, 'unrelated');
    return run(['--event', 'push', '--base', base], {}, root);
  };

  it('stays failing after a bump and recapture in one commit without a record', () => {
    const root = legacyRepo();
    put(root, PIN_FILE, pinFile(NEW));
    put(root, `${SNAPSHOT_DIR}/linux/drawing.png.png`, Buffer.from('recaptured'));
    commit(root, 'bump and recapture, no record');
    expect(unrelatedPush(root).status).toBe('fail');
  });

  it('stays failing after a bump followed by an unrelated edit inside the snapshot directory', () => {
    const root = legacyRepo();
    put(root, PIN_FILE, pinFile(NEW));
    commit(root, 'bump with no receipts');
    put(root, `${SNAPSHOT_DIR}/README.md`, 'notes');
    commit(root, 'touch the snapshot directory');
    expect(unrelatedPush(root).status).toBe('fail');
  });

  it('stays failing after a bump with a garbage record that is later deleted', () => {
    const root = legacyRepo();
    put(root, PIN_FILE, pinFile(NEW));
    put(root, PROVENANCE_PATH, '{ garbage');
    commit(root, 'bump with a garbage record');
    rmSync(join(root, PROVENANCE_PATH));
    commit(root, 'delete the garbage record');
    expect(unrelatedPush(root).status).toBe('fail');
  });

  // Windows CI run 49871814839 exceeded the prior limit in the named cases below.
  // Keep a bounded per-case budget for real Git or journal filesystem work.
  it('stays failing after baselines changed under an unchanged pin without a record', () => {
    const root = legacyRepo();
    put(root, `${SNAPSHOT_DIR}/win32/drawing.bmp.png`, Buffer.from('changed under the same pin'));
    commit(root, 'edit a baseline, no record');
    const r = unrelatedPush(root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain(`export baselines changed since pin ${OLD}`);
  }, 180_000);

  it('skips an unparseable historical pin instead of wedging every push as unverified', () => {
    const root = repo();
    put(root, PIN_FILE, `export const CHROME_FOR_TESTING_VERSION = process.env.V;\n`);
    for (const name of BASELINE_FILES) put(root, `${SNAPSHOT_DIR}/linux/${name}`, bytesFor('linux', name));
    commit(root, 'baselines with an unparseable pin');
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'make the pin parseable');
    expect(unrelatedPush(root).status).toBe('inactive');
  });

  it('stays failing after a record with the wrong newPin when a later unrelated push leaves the pin unchanged', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    const record = JSON.parse(readFileSync(join(root, PROVENANCE_PATH), 'utf8'));
    record.newPin = '157.0.0.0';
    put(root, PROVENANCE_PATH, JSON.stringify(record));
    const p1 = commit(root, 'P1: receipts naming the wrong pin');
    expect(run(['--event', 'push', '--base', base], {}, root).status).toBe('fail');
    put(root, 'README.md', 'x');
    commit(root, 'P2: unrelated');
    expect(run(['--event', 'push', '--base', p1], {}, root).status).toBe('fail');
  }, 180_000);

  it('keeps legacy baselines that predate the pin file inactive until the pin value first changes', () => {
    const root = repo();
    for (const platform of PLATFORMS) {
      for (const name of BASELINE_FILES) put(root, `${SNAPSHOT_DIR}/${platform}/${name}`, bytesFor(platform, name));
    }
    commit(root, 'legacy baselines before any pin file');
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'introduce the pin file');
    put(root, PIN_FILE, `// reformatted\n${pinFile(OLD)}`);
    const edited = commit(root, 'edit the pin file without changing the value');
    put(root, 'README.md', 'x');
    commit(root, 'unrelated');
    expect(run(['--event', 'push', '--base', edited], {}, root).status).toBe('inactive');
    put(root, PIN_FILE, pinFile(NEW));
    const bump = commit(root, 'bump with no receipts');
    put(root, 'README.md', 'y');
    commit(root, 'unrelated after the bump');
    expect(run(['--event', 'push', '--base', bump], {}, root).status).toBe('fail');
  });

  it('does not move the record commit for a pretty-print-only edit of provenance.json', () => {
    const { root } = landedBump();
    put(root, 'src/later.ts', 'export {};\n');
    commit(root, 'later unrelated work');
    const record = JSON.parse(readFileSync(join(root, PROVENANCE_PATH), 'utf8'));
    put(root, PROVENANCE_PATH, `${JSON.stringify({ note: 'reformatted', ...record }, null, 2)}\n`);
    const pretty = commit(root, 'prettier and an annotation on the record');
    put(root, 'src/even-later.ts', 'export {};\n');
    commit(root, 'more unrelated work');
    expect(run(['--event', 'push', '--base', pretty], {}, root)).toEqual({ status: 'pass', problems: [] });
  });

  it('moves the record commit when the evidence changes, so source edits before it are strays', () => {
    const { root } = landedBump();
    put(root, 'src/later.ts', 'export {};\n');
    commit(root, 'later unrelated work');
    put(root, `${SNAPSHOT_DIR}/linux/drawing.png.png`, Buffer.from('recaptured'));
    const record = JSON.parse(readFileSync(join(root, PROVENANCE_PATH), 'utf8'));
    record.captures.linux.files['drawing.png.png'] = sha256(Buffer.from('recaptured'));
    put(root, PROVENANCE_PATH, JSON.stringify(record));
    const recaptured = commit(root, 'new receipts still naming the old source');
    const r = run(['--event', 'push', '--base', recaptured], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('src/later.ts');
  });

  it('verifies from the tested commit alone after a force push when a record exists', () => {
    const { root } = landedBump();
    g(root, 'checkout', '-q', '--orphan', 'other');
    put(root, 'other.txt', 'x');
    const unrelated = commit(root, 'unrelated history');
    g(root, 'checkout', '-q', 'main');
    expect(run(['--event', 'push', '--base', unrelated], {}, root)).toEqual({ status: 'pass', problems: [] });
    expect(run(['--event', 'push', '--base', '0'.repeat(40)], {}, root)).toEqual({ status: 'pass', problems: [] });
  });

  it('fails stale baselines without a record after a force push', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    put(root, `${SNAPSHOT_DIR}/linux/drawing.png.png`, bytesFor('linux', 'drawing.png.png'));
    commit(root, 'baselines on the old pin');
    put(root, PIN_FILE, pinFile(NEW));
    commit(root, 'bump with no receipts');
    expect(run(['--event', 'push', '--base', '0'.repeat(40)], {}, root).status).toBe('fail');
  });

  it('passes a byte-identical recapture: baselines unchanged across the bump, fresh receipts for the new pin', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    for (const platform of PLATFORMS) {
      for (const name of BASELINE_FILES) put(root, `${SNAPSHOT_DIR}/${platform}/${name}`, bytesFor(platform, name));
    }
    const base = commit(root, 'legacy baselines on the old pin');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    commit(root, 'receipts only: the recapture produced identical bytes');
    const changed = g(root, 'diff', '--name-only', source, 'HEAD');
    expect(changed).toBe(PROVENANCE_PATH);
    expect(run(['--event', 'push', '--base', base], {}, root)).toEqual({ status: 'pass', problems: [] });
  });

  it('judges committed bytes, not the working tree', () => {
    const { root, landed } = landedBump();
    put(root, `${SNAPSHOT_DIR}/linux/drawing.png.png`, Buffer.from('uncommitted edit'));
    put(root, PROVENANCE_PATH, 'uncommitted garbage');
    expect(run(['--event', 'push', '--base', landed], {}, root).status).toBe('pass');
  });

  it('refuses baselines reached through a symlinked platform directory', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    const linuxDir = join(root, SNAPSHOT_DIR, 'linux');
    rmSync(linuxDir, { recursive: true });
    for (const name of BASELINE_FILES) put(root, `elsewhere/${name}`, bytesFor('linux', name));
    symlinkSync(join(root, 'elsewhere'), linuxDir);
    commit(root, 'recapture with a symlinked directory');
    const r = run(['--event', 'push', '--base', base], {}, root);
    expect(r.status).toBe('fail');
    for (const name of BASELINE_FILES) expect(text(r)).toContain(`linux/${name}: tracked PNG is missing`);
  });

  it('refuses a symlinked provenance.json even when its target is a valid record', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, PIN_FILE, pinFile(NEW));
    const source = commit(root, 'bump pin');
    writeReceipts(root, source);
    const record = join(root, PROVENANCE_PATH);
    put(root, 'record.json', readFileSync(record));
    rmSync(record);
    symlinkSync(join(root, 'record.json'), record);
    commit(root, 'recapture with a symlinked record');
    const r = run(['--event', 'push', '--base', base], {}, root);
    expect(r.status).toBe('fail');
    expect(text(r)).toContain('not a regular file');
  });

  it('ignores refs/replace objects that would substitute the tested tree', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, 'README.md', 'x');
    const head = commit(root, 'unrelated');
    g(root, 'checkout', '-q', '-b', 'decoy', base);
    put(root, PIN_FILE, pinFile(NEW));
    const decoy = commit(root, 'decoy with a different pin');
    g(root, 'checkout', '-q', 'main');
    g(root, 'replace', head, decoy);
    expect(g(root, 'show', `${head}:${PIN_FILE}`)).toContain(NEW);
    expect(run(['--event', 'push', '--base', base, '--head', head], {}, root).status).toBe('inactive');
  });

  it('does not compare pins across a base that is not an ancestor (force push); the tested commit decides', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'first');
    g(root, 'checkout', '-q', '--orphan', 'other');
    put(root, PIN_FILE, pinFile(NEW));
    const unrelated = commit(root, 'unrelated history');
    g(root, 'checkout', '-q', 'main');
    expect(run(['--event', 'push', '--base', unrelated], {}, root).status).toBe('inactive');
  });

  it('ignores GIT_DIR exported by a hook or caller instead of reading the wrong repository', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    const base = commit(root, 'base');
    put(root, 'README.md', 'x');
    commit(root, 'unrelated');
    const decoy = repo();
    put(decoy, PIN_FILE, pinFile(NEW));
    commit(decoy, 'decoy with a different pin');
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(decoy, '.git');
    try {
      expect(run(['--event', 'push', '--base', base], {}, root).status).toBe('inactive');
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it.each([
    ['an unknown commit', 'd'.repeat(40)],
    ['an all-zero base (new branch or first push)', '0'.repeat(40)],
    ['a malformed base', 'not-a-sha'],
    ['no base', undefined],
  ])('decides from the tested commit alone with %s', (_label, base) => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'only');
    const argv = ['--event', 'push', ...(base === undefined ? [] : ['--base', base])];
    expect(run(argv, {}, root).status).toBe('inactive');
    put(root, PIN_FILE, pinFile(NEW));
    commit(root, 'bump with no receipts');
    expect(run(argv, {}, root).status).toBe('fail');
  });
});

describe('wiring', () => {
  const ci = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8').replace(/\r\n?/g, '\n');
  const stepStart = ci.indexOf('- name: Verify export baseline provenance\n');

  it('runs the check only for push events, never pull_request or dispatch', () => {
    expect(stepStart).toBeGreaterThan(-1);
    const step = ci.slice(stepStart, ci.indexOf('\n      - name:', stepStart + 10));
    expect(step).toContain("if: ${{ github.event_name == 'push' }}");
    expect(step).toContain('check-export-baseline-provenance.mjs');
  });

  it('passes the push base through the environment, not by interpolating it into the shell', () => {
    const step = ci.slice(stepStart, ci.indexOf('\n      - name:', stepStart + 10));
    expect(step).toContain('PUSH_BASE: ${{ steps.push-base.outputs.base || github.event.before }}');
    expect(step).toContain('--base "$PUSH_BASE"');
    expect(step.split('run:')[1]).not.toContain('${{');
  });

  it('does not touch any local git hook (pre-push behaviour is unchanged)', () => {
    for (const hook of ['pre-push', 'pre-commit', 'commit-msg']) {
      expect(readFileSync(join(import.meta.dirname, `../../.husky/${hook}`), 'utf8')).not.toContain(
        'check-export-baseline-provenance'
      );
    }
  });
});
