import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

import viteConfig from '../../vite.config.ts';
import vitestConfig from '../../vitest.config.ts';
import vitestE2eConfig from '../../vitest.e2e.config.ts';
import { installFingerprint, NO_INSTALL_FINGERPRINT, TOOL_CACHE_DIRNAME, toolCachePaths } from '../lib/tool-cache.mjs';

// The last describe starts two real vitest processes; everything else is in-process and instant.
vi.setConfig({ testTimeout: 60_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const HELPER_URL = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib', 'tool-cache.mjs')).href;
const directories = [];

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});

const temporary = (prefix) => {
  // `realpathSync`: on macOS the temporary directory is a symlink, and the helper reports resolved paths.
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  directories.push(directory);
  return directory;
};

const isInside = (child, parent) => {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};
const hasNodeModulesSegment = (file) => file.split(/[\\/]/).includes('node_modules');

function installed(root, lockText) {
  mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', '.package-lock.json'), lockText);
}

describe('where a checkout keeps its tool caches', () => {
  it('keeps every path inside the checkout and none of them inside a node_modules', () => {
    const root = temporary('tool-cache-paths-');
    const paths = toolCachePaths(root, { fingerprint: 'abc123' });
    for (const key of ['base', 'vite', 'vitestModules', 'tsc']) {
      expect(path.isAbsolute(paths[key]), key).toBe(true);
      expect(isInside(paths[key], root), `${key} is inside the checkout`).toBe(true);
      expect(hasNodeModulesSegment(paths[key]), `${key} avoids node_modules`).toBe(false);
    }
    expect(path.basename(paths.base)).toBe(TOOL_CACHE_DIRNAME);
    // The two fingerprinted caches share one directory per install; tsc validates its own file.
    expect(paths.vite).toBe(path.join(paths.base, 'abc123', 'vite'));
    expect(paths.vitestModules).toBe(path.join(paths.base, 'abc123', 'vitest-modules'));
    expect(paths.tsc).toBe(path.join(paths.base, 'tsc'));
  });

  it('keys the vite and module caches on the installed tree, so a reinstall selects fresh ones', () => {
    const root = temporary('tool-cache-fingerprint-');
    installed(root, '{"packages":{"a":"1.0.0"}}');
    const first = installFingerprint(root);
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(installFingerprint(root), 'stable for an unchanged install').toBe(first);

    installed(root, '{"packages":{"a":"1.0.1"}}');
    const second = installFingerprint(root);
    expect(second).toMatch(/^[0-9a-f]{12}$/);
    expect(second, 'a changed install is a different fingerprint').not.toBe(first);
    expect(toolCachePaths(root).vite).not.toBe(toolCachePaths(root, { fingerprint: first }).vite);
    expect(toolCachePaths(root).tsc).toBe(toolCachePaths(root, { fingerprint: first }).tsc);
  });

  it('finds the installed tree the way Node finds node_modules: here, then each ancestor', () => {
    const outer = temporary('tool-cache-ancestor-');
    installed(outer, '{"packages":{"shared":"1"}}');
    const nested = path.join(outer, '.kilo', 'worktrees', 'task');
    mkdirSync(nested, { recursive: true });
    expect(installFingerprint(nested), 'a checkout with no node_modules uses its ancestor’s').toBe(
      installFingerprint(outer)
    );
    // A node_modules that holds only caches (no npm record) must not stop the walk.
    mkdirSync(path.join(nested, 'node_modules', '.vite'), { recursive: true });
    expect(installFingerprint(nested)).toBe(installFingerprint(outer));
    // Its own install wins over the ancestor's.
    installed(nested, '{"packages":{"own":"2"}}');
    expect(installFingerprint(nested)).not.toBe(installFingerprint(outer));
  });

  it('has a stated fingerprint when nothing is installed, and does not hide an unreadable record', () => {
    const empty = temporary('tool-cache-empty-');
    // `temporary` lives under the OS temp directory, which has no node_modules above it on any supported host.
    expect(installFingerprint(empty)).toBe(NO_INSTALL_FINGERPRINT);

    const broken = temporary('tool-cache-broken-');
    // A directory where the file should be: reading it fails with EISDIR, which is not "absent".
    mkdirSync(path.join(broken, 'node_modules', '.package-lock.json'), { recursive: true });
    expect(() => installFingerprint(broken)).toThrow(/EISDIR/);
  });
});

describe('the three tsconfigs keep their buildinfo in the checkout', () => {
  const projects = ['tsconfig.app.json', 'tsconfig.node.json', 'tsconfig.e2e.json'];

  it.each(projects)('%s writes to the agreed directory, outside any node_modules', (name) => {
    const read = ts.readConfigFile(path.join(REPO_ROOT, name), ts.sys.readFile);
    expect(read.error, 'the file parses').toBeUndefined();
    const buildInfo = read.config.compilerOptions.tsBuildInfoFile;
    expect(typeof buildInfo).toBe('string');
    const resolved = path.resolve(REPO_ROOT, buildInfo);
    expect(hasNodeModulesSegment(resolved), `${buildInfo} avoids node_modules`).toBe(false);
    expect(resolved).toBe(path.join(toolCachePaths(REPO_ROOT).tsc, `${name.replace(/\.json$/, '')}.tsbuildinfo`));
  });
});

describe('the vite and vitest configs take their caches from the helper', () => {
  const expected = toolCachePaths(REPO_ROOT);

  it.each([
    ['vite.config.ts', viteConfig, undefined],
    ['vitest.config.ts', vitestConfig, 'test'],
    ['vitest.e2e.config.ts', vitestE2eConfig, 'test'],
  ])('%s sets a checkout-local cacheDir', (_name, config) => {
    expect(config.cacheDir).toBe(expected.vite);
    expect(isInside(config.cacheDir, REPO_ROOT)).toBe(true);
    expect(hasNodeModulesSegment(config.cacheDir)).toBe(false);
  });

  it.each([
    ['vitest.config.ts', vitestConfig],
    ['vitest.e2e.config.ts', vitestE2eConfig],
  ])('%s sets a checkout-local module cache', (_name, config) => {
    expect(config.test.fsModuleCachePath).toBe(expected.vitestModules);
    expect(isInside(config.test.fsModuleCachePath, REPO_ROOT)).toBe(true);
    expect(hasNodeModulesSegment(config.test.fsModuleCachePath)).toBe(false);
  });

  it('is gitignored and ignored by eslint, so a cache is never mistaken for work', () => {
    const ignored = readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim());
    expect(ignored).toContain(TOOL_CACHE_DIRNAME);
    // eslint.config.js cannot be imported under vitest (it reads import.meta.url as a file: URL), so its
    // global-ignores entry is read as text: a bare `eslint .` would otherwise lint transformed cache output.
    const eslintSource = readFileSync(path.join(REPO_ROOT, 'eslint.config.js'), 'utf8');
    expect(eslintSource).toMatch(new RegExp(`['"]${TOOL_CACHE_DIRNAME.replace('.', '\\.')}['"],`));
  });
});

// A real run, because a key that a tool ignores would pass every check above. The "shared toolchain" is a
// private directory of symlinks to the real packages, without the three cache directories, so a write into it
// is attributable to this run alone and can never touch the real tree.
describe.skipIf(process.platform === 'win32')('a real vitest run, against a toolchain shared by symlink', () => {
  const CACHE_NAMES = new Set(['.vite', '.vitest-cache', '.tmp']);
  const toolchain = path.dirname(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')));
  const vitestEntry = path.join(toolchain, 'vitest', 'vitest.mjs');

  function sandbox(configSource) {
    const project = temporary('tool-cache-run-');
    const shared = path.join(project, '..', `${path.basename(project)}-toolchain`);
    mkdirSync(shared);
    directories.push(shared);
    for (const name of readdirSync(toolchain)) {
      if (!CACHE_NAMES.has(name)) symlinkSync(path.join(toolchain, name), path.join(shared, name));
    }
    symlinkSync(shared, path.join(project, 'node_modules'));
    writeFileSync(
      path.join(project, 'sample.test.mjs'),
      "import { expect, it } from 'vitest';\nit('runs', () => expect(1).toBe(1));\n"
    );
    writeFileSync(path.join(project, 'vitest.config.mjs'), configSource);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')));
    const run = spawnSync(
      process.execPath,
      [vitestEntry, '--run', '--root', project, '--config', path.join(project, 'vitest.config.mjs')],
      { cwd: project, env, encoding: 'utf8' }
    );
    return { project, shared, run, writtenIntoShared: readdirSync(shared).filter((name) => CACHE_NAMES.has(name)) };
  }

  const configWith = (body) => `import { defineConfig } from 'vitest/config';
import { toolCachePaths } from ${JSON.stringify(HELPER_URL)};
const cache = toolCachePaths(import.meta.dirname);
export default defineConfig(${body});
`;

  it('writes its caches into the checkout and nothing into the shared toolchain', () => {
    const { project, run, writtenIntoShared } = sandbox(
      configWith(
        '{ cacheDir: cache.vite, test: { include: ["sample.test.mjs"], fsModuleCachePath: cache.vitestModules } }'
      )
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(writtenIntoShared, 'nothing was written into the shared toolchain').toEqual([]);
    const local = toolCachePaths(project);
    expect(readdirSync(local.vitestModules).length, 'the module cache is in the checkout').toBeGreaterThan(0);
    expect(readdirSync(path.join(local.vite, 'vitest')).length, 'the results cache is in the checkout').toBeGreaterThan(
      0
    );
  });

  it('control: the same run without those settings does write into the shared toolchain', () => {
    // Without this, "nothing was written" could mean that the probe cannot see a write.
    const { run, writtenIntoShared } = sandbox(configWith('{ test: { include: ["sample.test.mjs"] } }'));
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(writtenIntoShared.sort()).toEqual(['.vite', '.vitest-cache']);
  });
});
