import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import { TOOL_CACHE_DIRNAME, toolCachePaths } from '../lib/tool-cache.mjs';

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

describe('where a checkout keeps its tool caches', () => {
  it('keeps every path inside the checkout, none inside a node_modules, and all of them under vite’s cacheDir', () => {
    const root = temporary('tool-cache-paths-');
    const paths = toolCachePaths(root);
    for (const key of ['base', 'vite', 'vitestModules', 'tsc']) {
      expect(path.isAbsolute(paths[key]), key).toBe(true);
      expect(hasNodeModulesSegment(paths[key]), `${key} avoids node_modules`).toBe(false);
    }
    expect(path.basename(paths.base)).toBe(TOOL_CACHE_DIRNAME);
    expect(paths.vite).toBe(paths.base);
    expect(isInside(paths.vite, root)).toBe(true);
    // Vite's dev server ignores `<cacheDir>/**`, so the other two caches must sit beneath it to stay out of its watcher.
    expect(isInside(paths.vitestModules, paths.vite)).toBe(true);
    expect(isInside(paths.tsc, paths.vite)).toBe(true);
    expect(paths.vitestModules).not.toBe(paths.tsc);
  });

  it('does not depend on the working directory or on whether the root is given relative', () => {
    const root = temporary('tool-cache-relative-');
    expect(toolCachePaths(path.relative(process.cwd(), root))).toEqual(toolCachePaths(root));
  });
});

// Discovery asks git, so a config or a tsconfig added anywhere in the repository, tracked or not yet added, is seen.
function listedFiles(...pathspecs) {
  const run = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (run.status !== 0) throw new Error(`git ls-files failed: ${run.stderr}`);
  return run.stdout.split('\0').filter(Boolean).sort();
}

describe('every tsconfig keeps its buildinfo in the checkout', () => {
  // A new project is a decision to make here, not a default to inherit: without a named buildinfo `tsc -b` writes
  // `<name>.tsbuildinfo` next to the tsconfig, in the repository root.
  const PROJECTS = ['tsconfig.app.json', 'tsconfig.e2e.json', 'tsconfig.node.json'];
  const SOLUTION_STUB = 'tsconfig.json';
  const read = (name) => {
    const result = ts.readConfigFile(path.join(REPO_ROOT, name), ts.sys.readFile);
    expect(result.error, `${name} parses`).toBeUndefined();
    return result.config;
  };

  it('is the solution stub plus exactly the three known projects, so a fourth cannot slip in unreviewed', () => {
    expect(listedFiles(':(glob)**/tsconfig*.json')).toEqual([...PROJECTS, SOLUTION_STUB].sort());
  });

  it('keeps the stub a stub: it owns no files, so it builds nothing and has no buildinfo of its own', () => {
    const config = read(SOLUTION_STUB);
    expect(config.files).toEqual([]);
    expect(config.compilerOptions?.tsBuildInfoFile).toBeUndefined();
  });

  it.each(PROJECTS)('%s names its buildinfo under the agreed directory, outside any node_modules', (name) => {
    const buildInfo = read(name).compilerOptions?.tsBuildInfoFile;
    expect(buildInfo, `${name} names a tsBuildInfoFile`).toEqual(expect.any(String));
    const resolved = path.resolve(REPO_ROOT, buildInfo);
    expect(hasNodeModulesSegment(resolved), `${buildInfo} avoids node_modules`).toBe(false);
    expect(resolved).toBe(path.join(toolCachePaths(REPO_ROOT).tsc, `${name.replace(/\.json$/, '')}.tsbuildinfo`));
  });
});

describe('the vite and vitest configs take their caches from the helper', () => {
  const expected = toolCachePaths(REPO_ROOT);
  // Same reasoning as the tsconfigs: a new config must be listed here, with its cache settings, to be accepted.
  const CONFIGS = {
    'vite.config.ts': viteConfig,
    'vitest.config.ts': vitestConfig,
    'vitest.e2e.config.ts': vitestE2eConfig,
  };

  it('are exactly the three known config files, anywhere in the repository, so a fourth cannot slip in unreviewed', () => {
    expect(listedFiles(':(glob)**/*vite*.config.*')).toEqual(Object.keys(CONFIGS).sort());
  });

  it.each(Object.entries(CONFIGS))('%s sets a checkout-local cacheDir', (_name, config) => {
    expect(config.cacheDir).toBe(expected.vite);
    expect(isInside(config.cacheDir, REPO_ROOT)).toBe(true);
    expect(hasNodeModulesSegment(config.cacheDir)).toBe(false);
  });

  it.each([
    ['vitest.config.ts', vitestConfig],
    ['vitest.e2e.config.ts', vitestE2eConfig],
  ])('%s sets a checkout-local module cache beneath its cacheDir', (_name, config) => {
    expect(config.test.fsModuleCachePath).toBe(expected.vitestModules);
    expect(isInside(config.test.fsModuleCachePath, config.cacheDir)).toBe(true);
    expect(hasNodeModulesSegment(config.test.fsModuleCachePath)).toBe(false);
  });
});

describe('a cache is never mistaken for work', () => {
  // Everything any of the three tools writes lives beneath `.vite`; these are representative.
  const CACHED = [
    TOOL_CACHE_DIRNAME,
    `${TOOL_CACHE_DIRNAME}/vitest-modules/entry`,
    `${TOOL_CACHE_DIRNAME}/vitest/ab12/results.json`,
    `${TOOL_CACHE_DIRNAME}/deps/chunk.js`,
    `${TOOL_CACHE_DIRNAME}/tsc/tsconfig.app.tsbuildinfo`,
  ];

  it('is ignored by git, asked of git itself so any ignore rule counts and a later re-include is seen', () => {
    const ignored = (file) =>
      spawnSync('git', ['check-ignore', '-q', '--', file], { cwd: REPO_ROOT, encoding: 'utf8' }).status;
    for (const file of CACHED) expect(ignored(file), `${file} is ignored by git`).toBe(0);
    expect(ignored('package.json'), 'control: a tracked file is not ignored').toBe(1);
  });

  it('is ignored by eslint, asked of eslint with the real config, so a bare `eslint .` never lints cache output', async () => {
    const { ESLint } = await import('eslint');
    const eslint = new ESLint({ cwd: REPO_ROOT });
    // ESLint ignores by file, so ask about a file beneath each cached directory rather than the directory itself.
    for (const file of CACHED.slice(1)) {
      expect(await eslint.isPathIgnored(path.join(REPO_ROOT, `${file}.js`)), `${file} is ignored by eslint`).toBe(true);
    }
    expect(await eslint.isPathIgnored(path.join(REPO_ROOT, 'src', 'main.tsx')), 'control: source is linted').toBe(
      false
    );
  });
});

// A real run, because a key that a tool ignores would pass every check above. The "shared toolchain" is a
// private directory of symlinks to the real packages, without the cache directories, so a write into it is
// attributable to this run alone and can never touch the real tree. `--configLoader runner` keeps Vite's config
// loader from writing its transient bundle into `node_modules/.vite-temp` (see scripts/lib/tool-cache.mjs); that
// one residual is why the farm is asserted to hold nothing but symlinks rather than only to lack three names.
describe.skipIf(process.platform === 'win32')('a real vitest run, against a toolchain shared by symlink', () => {
  const CACHE_NAMES = new Set(['.vite', '.vitest-cache', '.tmp', '.vite-temp']);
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
      [vitestEntry, '--run', '--root', project, '--config', path.join(project, 'vitest.config.mjs')].concat([
        '--configLoader',
        'runner',
      ]),
      { cwd: project, env, encoding: 'utf8' }
    );
    // Everything in the shared toolchain that is not a symlink to the real package was written by the run.
    const written = readdirSync(shared)
      .filter((name) => !lstatSync(path.join(shared, name)).isSymbolicLink())
      .sort();
    return { project, run, written };
  }

  const configWith = (body) => `import { defineConfig } from 'vitest/config';
import { toolCachePaths } from ${JSON.stringify(HELPER_URL)};
const cache = toolCachePaths(import.meta.dirname);
export default defineConfig(${body});
`;

  it('writes its caches into the checkout and nothing into the shared toolchain', () => {
    const { project, run, written } = sandbox(
      configWith(
        '{ cacheDir: cache.vite, test: { include: ["sample.test.mjs"], fsModuleCachePath: cache.vitestModules } }'
      )
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(written, 'nothing was written into the shared toolchain').toEqual([]);
    const local = toolCachePaths(project);
    expect(readdirSync(local.vitestModules).length, 'the module cache is in the checkout').toBeGreaterThan(0);
    expect(readdirSync(path.join(local.vite, 'vitest')).length, 'the results cache is in the checkout').toBeGreaterThan(
      0
    );
  });

  it('control: the same run without those settings does write into the shared toolchain', () => {
    // Without this, "nothing was written" could mean that the probe cannot see a write.
    const { run, written } = sandbox(configWith('{ test: { include: ["sample.test.mjs"] } }'));
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(written).toEqual(['.vite', '.vitest-cache']);
  });
});
