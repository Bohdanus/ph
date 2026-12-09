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
  parsePin,
  run,
} from '../check-export-baseline-provenance.mjs';

// The real-Git cases spawn a few dozen short `git` children; this is the declared budget the suite-budgets guard requires.
vi.setConfig({ testTimeout: 15_000 });

const OLD = '156.0.8078.80';
const NEW = '158.0.1.2';
const SRC = 'a'.repeat(40);
const WF = 'b'.repeat(40);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bytesFor = (platform, name) => Buffer.from(`png:${platform}:${name}`);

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
  it('is inactive while the pin is unchanged, even with no provenance at all (no legacy backfill)', () => {
    expect(verdict({ headPin: OLD, provenance: undefined })).toEqual({ status: 'inactive', problems: [] });
  });

  it('passes a bump with valid receipts for all three platforms and seven files each', () => {
    expect(verdict()).toEqual({ status: 'pass', problems: [] });
  });

  it('passes a byte-identical recapture: identical bytes are fine when the new capture evidence matches', () => {
    // The tracked bytes did not change from the previous pin, but the receipts are for the new capture.
    expect(verdict({ readBaseline: bytesFor }).status).toBe('pass');
  });

  it('does not certify when the push base is unavailable', () => {
    const r = verdict({ baseAvailable: false });
    expect(r.status).toBe('unverified');
    expect(r.problems[0]).toContain('could not be made');
  });

  it.each([
    ['base', { basePin: null }],
    ['tested commit', { headPin: null }],
  ])('does not certify an unreadable or ambiguous pin at the %s', (_label, overrides) => {
    expect(verdict(overrides).status).toBe('unverified');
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
    expect(r.problems.join('\n')).toContain(expected);
  });

  it('fails when a tracked PNG is missing', () => {
    const r = verdict({
      readBaseline: (platform, name) =>
        platform === 'linux' && name === 'drawing.png.png' ? null : bytesFor(platform, name),
    });
    expect(r.status).toBe('fail');
    expect(r.problems.join('\n')).toContain('linux/drawing.png.png: tracked PNG is missing');
  });

  it('fails when the tracked bytes changed after the receipt was written (metadata-only edit is not evidence)', () => {
    const r = verdict({ readBaseline: (platform, name) => Buffer.from(`edited:${platform}:${name}`) });
    expect(r.status).toBe('fail');
  });

  it('fails when the captured source is not an ancestor of the tested commit', () => {
    expect(verdict({ isAncestor: () => false }).problems.join('\n')).toContain('not an ancestor');
  });

  it('fails when the captured source still carries the old pin (capture predates the bump)', () => {
    const r = verdict({ pinAt: () => OLD });
    expect(r.status).toBe('fail');
    expect(r.problems.join('\n')).toContain('captured source carries pin');
  });

  it('fails when anything except baselines and provenance changed after the captured source', () => {
    const r = verdict({ changedPathsSince: () => ['src/App.tsx', PROVENANCE_PATH] });
    expect(r.status).toBe('fail');
    expect(r.problems.join('\n')).toContain('src/App.tsx');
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
    expect(r.problems.join('\n')).toContain('src/changed-after-capture.ts');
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
    expect(r.problems.join('\n')).toContain('linux/drawing.gif.png: tracked PNG is missing');
  });

  it('does not certify a base that is not an ancestor of the tested commit (force push)', () => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'first');
    g(root, 'checkout', '-q', '--orphan', 'other');
    put(root, PIN_FILE, pinFile(NEW));
    const unrelated = commit(root, 'unrelated history');
    g(root, 'checkout', '-q', 'main');
    expect(run(['--event', 'push', '--base', unrelated], {}, root).status).toBe('unverified');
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
  ])('does not certify %s', (_label, base) => {
    const root = repo();
    put(root, PIN_FILE, pinFile(OLD));
    commit(root, 'only');
    const argv = ['--event', 'push', ...(base === undefined ? [] : ['--base', base])];
    expect(run(argv, {}, root).status).toBe('unverified');
  });
});

describe('wiring', () => {
  const ci = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8');
  const stepStart = ci.indexOf('- name: Verify export baseline provenance on a Chrome pin change');

  it('runs the check only for push events, never pull_request or dispatch', () => {
    expect(stepStart).toBeGreaterThan(-1);
    const step = ci.slice(stepStart, ci.indexOf('\n      - name:', stepStart + 10));
    expect(step).toContain("if: ${{ github.event_name == 'push' }}");
    expect(step).toContain('check-export-baseline-provenance.mjs');
  });

  it('passes the push base through the environment, not by interpolating it into the shell', () => {
    const step = ci.slice(stepStart, ci.indexOf('\n      - name:', stepStart + 10));
    expect(step).toContain('PUSH_BASE: ${{ github.event.before }}');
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
