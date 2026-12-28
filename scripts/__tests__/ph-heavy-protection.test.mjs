/**
 * PEWORK-268 / PEDEC-30: a main publication must never run its gate unprotected. Exercised through the REAL
 * `scripts/ph-heavy.mjs` entrypoint and the real lock; the guarded command appends to a counter file, so
 * "zero heavy starts" is the observed number of times the command ran.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { protectionFailureAction } from '../lib/protection-policy.mjs';

vi.setConfig({ testTimeout: 40_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const HEAVY = path.join(REPO_ROOT, 'scripts/ph-heavy.mjs');

// The heavy-slot facility (scripts/lib/ph-lock) exists for linux and darwin only: it is a perl/fcntl keeper, and
// `inspectLockFilesystem` refuses any other platform. On Windows the slot can never be held, by design, so the tests
// that need a real holder (a free slot that is granted, a busy slot that is observed) cannot run there. What Windows
// must still prove is the fail-closed half, which the simulated-win32 test below proves on every platform.
const HAS_SLOT_FACILITY = process.platform === 'linux' || process.platform === 'darwin';

let dir;
let counter;
const children = [];

const env = (extra = {}) => ({
  ...process.env,
  PH_HEAVY_HELD: '',
  PH_HEAVY_SLOTS: '1',
  PH_HEAVY_REQUIRE_PROTECTION: '',
  PH_LOCK_MAX_WAIT: '',
  PH_LOCK_DIR: path.join(dir, 'locks'),
  ...extra,
});
const starts = () => (existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0);
// `gate:push` without the requirement is a branch push's gate and takes no slot at all, so the controls that expect
// an unprotected start use another label.
const runHeavy = (extra, label = 'gate:push') =>
  spawnSync(
    process.execPath,
    [
      HEAVY,
      label,
      '--',
      process.execPath,
      '-e',
      `require('fs').appendFileSync(${JSON.stringify(counter)}, 'start\\n')`,
    ],
    { cwd: REPO_ROOT, env: env(extra), encoding: 'utf8', timeout: 30_000 }
  );

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'ph-heavy-prot-'));
  counter = path.join(dir, 'starts');
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

/** Holds the one heavy slot until killed; resolves once it is actually held. */
async function holdSlot() {
  const child = spawn(
    process.execPath,
    [HEAVY, 'holder', '--', process.execPath, '-e', 'setTimeout(() => {}, 60000)'],
    {
      cwd: REPO_ROOT,
      env: env(),
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  );
  children.push(child);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('holder never took the slot')), 15_000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('heavy slot held')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return child;
}

describe('ph-heavy with PH_HEAVY_REQUIRE_PROTECTION=1 (main publication)', () => {
  it('lock facility unavailable: DEFERRED, exit 75, the command is never started', () => {
    writeFileSync(path.join(dir, 'blocker'), 'not a directory');
    const result = runHeavy({
      PH_HEAVY_REQUIRE_PROTECTION: '1',
      PH_LOCK_DIR: path.join(dir, 'blocker', 'locks'),
    });
    expect(result.status).toBe(75);
    expect(result.stderr).toMatch(/DEFERRED/);
    expect(starts()).toBe(0);
  });

  it('a platform without the slot facility (simulated win32, any host): DEFERRED, exit 75, zero starts', () => {
    // The child is told it runs on win32 before any script loads; `inspectLockFilesystem` then refuses the platform
    // exactly as on a hosted Windows runner (PEWORK-268 attempt 2, CI #365 job 150993005017).
    const asWin32 = `--import=data:text/javascript,${encodeURIComponent("Object.defineProperty(process,'platform',{value:'win32'})")}`;
    const result = runHeavy({ PH_HEAVY_REQUIRE_PROTECTION: '1', NODE_OPTIONS: asWin32 });
    expect(result.status).toBe(75);
    expect(result.stderr).toMatch(/DEFERRED: the heavy slot could not be held \(unsupported platform win32\)/);
    expect(starts()).toBe(0);
  });

  // An inherited PH_HEAVY_HELD=1 is a claim, not a slot. CI and a platform without the facility are exempt from the
  // one-suite-at-a-time rule, never from having to prove a slot here.
  it('a stale PH_HEAVY_HELD=1 on a platform without the slot facility: DEFERRED, zero starts', () => {
    const asWin32 = `--import=data:text/javascript,${encodeURIComponent("Object.defineProperty(process,'platform',{value:'win32'})")}`;
    const result = runHeavy({ PH_HEAVY_REQUIRE_PROTECTION: '1', PH_HEAVY_HELD: '1', NODE_OPTIONS: asWin32 });
    expect(result.status).toBe(75);
    expect(starts()).toBe(0);
  });

  it('a stale PH_HEAVY_HELD=1 with an inherited CI=true and no usable lock directory: DEFERRED, zero starts', () => {
    writeFileSync(path.join(dir, 'blocker'), 'not a directory');
    const result = runHeavy({
      CI: 'true',
      PH_HEAVY_REQUIRE_PROTECTION: '1',
      PH_HEAVY_HELD: '1',
      PH_LOCK_DIR: path.join(dir, 'blocker', 'locks'),
    });
    expect(result.status).toBe(75);
    expect(starts()).toBe(0);
  });

  it.skipIf(!HAS_SLOT_FACILITY)('CI=true: a stale PH_HEAVY_HELD=1 takes a real slot instead of being believed', () => {
    const result = runHeavy({ CI: 'true', PH_HEAVY_REQUIRE_PROTECTION: '1', PH_HEAVY_HELD: '1' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/heavy slot held/);
    expect(result.stdout).not.toContain('reusing the caller');
  });

  it.skipIf(!HAS_SLOT_FACILITY)('CI=true: a command nested under the real holder reuses its slot', () => {
    const inner = `const r = require('child_process').spawnSync(process.execPath, [${JSON.stringify(HEAVY)}, 'tsc', '--', process.execPath, '-e', ''], { env: process.env, encoding: 'utf8' }); process.stdout.write(r.stdout); process.exit(r.status ?? 1);`;
    const result = spawnSync(process.execPath, [HEAVY, 'gate:push', '--', process.execPath, '-e', inner], {
      cwd: REPO_ROOT,
      env: env({ CI: 'true', PH_HEAVY_REQUIRE_PROTECTION: '1', PH_LOCK_MAX_WAIT: '5s' }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('reusing the caller');
  });

  it('control: the same unavailable lock WITHOUT the requirement still runs unprotected (non-publishing work is unchanged)', () => {
    writeFileSync(path.join(dir, 'blocker'), 'not a directory');
    const result = runHeavy({ PH_LOCK_DIR: path.join(dir, 'blocker', 'locks') }, 'tsc');
    expect(result.status).toBe(0);
    expect(starts()).toBe(1);
  });

  it.skipIf(!HAS_SLOT_FACILITY)(
    'slot busy for the whole bounded wait: DEFERRED with zero starts, not a silent unprotected run',
    async () => {
      await holdSlot();
      const result = runHeavy({ PH_HEAVY_REQUIRE_PROTECTION: '1', PH_LOCK_MAX_WAIT: '1s' });
      expect(result.status).toBe(75);
      expect(result.stderr).toMatch(/DEFERRED/);
      expect(starts()).toBe(0);
    }
  );

  it.skipIf(!HAS_SLOT_FACILITY)(
    'control: the same busy wait WITHOUT the requirement continues unprotected (the defect this closes)',
    async () => {
      await holdSlot();
      const result = runHeavy({ PH_LOCK_MAX_WAIT: '1s' }, 'tsc');
      expect(result.status).toBe(0);
      expect(starts()).toBe(1);
    }
  );

  it.skipIf(!HAS_SLOT_FACILITY)('a free slot with the requirement runs the command once and exits 0', () => {
    const result = runHeavy({ PH_HEAVY_REQUIRE_PROTECTION: '1' });
    expect(result.status).toBe(0);
    expect(starts()).toBe(1);
    expect(result.stdout).toMatch(/heavy slot held/);
  });
});

describe('.husky/pre-push marks only main publications as protection-required', () => {
  const hook = path.join(REPO_ROOT, '.husky/pre-push');

  /** `inherited` is what the pusher's environment already holds for the variable: a hook that only SETS it on main
   *  would let an inherited '1' leak into every other push, so the cases below start from both an empty and a set value. */
  function runHook(stdin, inherited = '') {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    // `node scripts/stale-branch-files.mjs` is stubbed; `npm run gate:push` reports the variable it inherited. The
    // publication check answers "not a publication" (3; verified and refused are publication-batch.test.mjs) and the
    // pass-stamp check "no reusable pass", so the hook goes on to the gate this test is about.
    writeFileSync(
      path.join(bin, 'node'),
      '#!/bin/sh\ncase "$1" in *publication-push-check.mjs) exit 3;; *push-gate-stamp.mjs) exit 1;; esac\nexit 0\n',
      { mode: 0o755 }
    );
    writeFileSync(
      path.join(bin, 'npm'),
      `#!/bin/sh\necho "REQUIRE=[$PH_HEAVY_REQUIRE_PROTECTION]" >> ${JSON.stringify(path.join(dir, 'seen'))}\n`,
      { mode: 0o755 }
    );
    spawnSync('sh', [hook], {
      cwd: REPO_ROOT,
      input: stdin,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PH_HEAVY_REQUIRE_PROTECTION: inherited },
      encoding: 'utf8',
    });
    return readFileSync(path.join(dir, 'seen'), 'utf8').trim();
  }

  it('a push updating refs/heads/main requires protection', () => {
    expect(runHook('refs/heads/x aaa refs/heads/main bbb\n')).toBe('REQUIRE=[1]');
  });

  it('control: a push of any other ref does not (feature-branch pushes keep today’s behaviour)', () => {
    expect(runHook('refs/heads/x aaa refs/heads/x bbb\n')).toBe('REQUIRE=[]');
  });

  it('an inherited value cannot leak into a non-main push', () => {
    expect(runHook('refs/heads/x aaa refs/heads/other bbb\n', '1')).toBe('REQUIRE=[]');
  });

  // One hook run per test: the stub appends to a single file, so a second run would read two lines.
  it.each(['1', '0'])('an inherited %s does not change a main publication (required either way)', (inherited) => {
    expect(runHook('refs/heads/x aaa refs/heads/main bbb\n', inherited)).toBe('REQUIRE=[1]');
  });

  it('an inherited non-1 value is cleared for a non-main push too', () => {
    expect(runHook('refs/heads/x aaa refs/heads/other bbb\n', '0')).toBe('REQUIRE=[]');
  });
});

describe('process-group registration failure (the lock is real, only registerGroup is forced to fail)', () => {
  // The real lock cannot be made to refuse a registration on demand, so a module hook rewrites the real
  // `registerGroup` of scripts/lib/ph-lock/index.mjs in the child: PH_TEST_REGISTER_FAULT=refused returns false (the
  // keeper never confirmed) and =identity throws the Darwin identity error. The hook throws if its anchor is gone, so
  // a refactor of the lock cannot leave these tests passing without a fault.
  const FAULT_HOOK = `
import { registerHooks } from 'node:module';
const ANCHOR = 'registerGroup: async (pgid, groupIdentityToken = null) => {';
const FAULT = "if (process.env.PH_TEST_REGISTER_FAULT === 'refused') return false; " +
  "if (process.env.PH_TEST_REGISTER_FAULT === 'identity') throw darwinGroupIdentityRequiredError('forced identity failure');";
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith('/scripts/lib/ph-lock/index.mjs')) return result;
    const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
    if (!source.includes(ANCHOR)) throw new Error('registration fault anchor not found in ph-lock');
    return { ...result, source: source.replace(ANCHOR, ANCHOR + FAULT) };
  },
});
`;
  const withFault = (fault, extra = {}) => ({
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(FAULT_HOOK)}`,
    PH_TEST_REGISTER_FAULT: fault,
    ...extra,
  });

  it.skipIf(!HAS_SLOT_FACILITY)(
    'control: the fault hook changes nothing while no fault is requested (the slot is held and the command runs)',
    () => {
      const result = runHeavy(withFault('', { PH_HEAVY_REQUIRE_PROTECTION: '1' }));
      expect(result.status).toBe(0);
      expect(starts()).toBe(1);
      expect(result.stdout).toMatch(/heavy slot held/);
    }
  );

  it.skipIf(!HAS_SLOT_FACILITY)(
    'a main publication whose registration is refused: DEFERRED, exit 75, START is never sent',
    () => {
      const result = runHeavy(withFault('refused', { PH_HEAVY_REQUIRE_PROTECTION: '1' }));
      expect(result.stderr).toMatch(/DEFERRED: process group registration failed; nothing was started/);
      expect(result.status).toBe(75);
      expect(starts()).toBe(0);
    }
  );

  it.skipIf(!HAS_SLOT_FACILITY)(
    'control: the same refused registration WITHOUT the requirement runs unprotected and warns',
    () => {
      const result = runHeavy(withFault('refused'), 'tsc');
      expect(result.stderr).toMatch(/UNPROTECTED: process group registration failed/);
      expect(result.status).toBe(0);
      expect(starts()).toBe(1);
    }
  );

  it.skipIf(!HAS_SLOT_FACILITY)(
    'a main publication whose process group identity is required but missing: DEFERRED, exit 75, zero starts',
    () => {
      const result = runHeavy(withFault('identity', { PH_HEAVY_REQUIRE_PROTECTION: '1' }));
      expect(result.stderr).toMatch(/DEFERRED: process group identity could not be registered; nothing was started/);
      expect(result.status).toBe(75);
      expect(starts()).toBe(0);
    }
  );

  it.skipIf(!HAS_SLOT_FACILITY)(
    'control: the same identity failure WITHOUT the requirement fails (exit 1) and still starts nothing',
    () => {
      const result = runHeavy(withFault('identity'), 'tsc');
      expect(result.stderr).toMatch(/forced identity failure/);
      expect(result.stderr).not.toMatch(/DEFERRED/);
      expect(result.status).toBe(1);
      expect(starts()).toBe(0);
    }
  );
});

describe('protection failure policy', () => {
  it('a main publication defers; any other run keeps the unprotected fallback', () => {
    expect(protectionFailureAction({ requireProtection: true })).toBe('defer');
    expect(protectionFailureAction({ requireProtection: false })).toBe('unprotected');
  });

  it('ph-heavy routes its registration-failure branch through that policy (guards against a bypass)', () => {
    const source = readFileSync(HEAVY, 'utf8');
    expect(source).toMatch(/protectionFailureAction\(\{ requireProtection: mustProtect \}\) === 'defer'/);
    expect(source).not.toMatch(/if \(requireProtection\) \{\s*deferred = 'process group/);
  });
});
