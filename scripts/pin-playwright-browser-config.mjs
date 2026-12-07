import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LEGACY_CHANNEL = /^([ \t]*)channel: process\.env\.PLAYWRIGHT_CHANNEL \?\? 'chrome',(\r?)$/gm;
const BROWSER_SELECTION_SPREAD = /^([ \t]*)\.\.\.browserSelection,(\r?)$/gm;
const TEST_BASE_URL_DECLARATION = /^const testBaseUrl = configuredBaseUrl \?\? baseUrl;\r?\n/gm;
const CONFIGURED_CHANNEL_DECLARATION = /^const configuredChannel = process\.env\.PLAYWRIGHT_CHANNEL;$/gm;
const PINNED_PATH_DECLARATION = /^const pinnedChromePath = process\.env\.PLAYWRIGHT_CHROME_PATH;$/gm;
const BROWSER_SELECTION_DECLARATION = /^const browserSelection\s*=/gm;
const PROJECTS_DECLARATION = /^[ \t]*projects\s*:\s*\[/gm;
const SUPPORTED_CHROME_PROJECT_NAMES = new Set(['Google Chrome', 'Google Chrome HiDPI']);
const SELECTION_BLOCK = [
  'const configuredChannel = process.env.PLAYWRIGHT_CHANNEL;',
  'const pinnedChromePath = process.env.PLAYWRIGHT_CHROME_PATH;',
  'const browserSelection =',
  "  pinnedChromePath && (!configuredChannel || configuredChannel === 'chrome')",
  '    ? { launchOptions: { executablePath: pinnedChromePath } }',
  "    : { channel: configuredChannel ?? 'chrome' };",
].join('\n');
const PINNED_CHROME_SELECTION_BLOCK = [
  'const configuredChannel = process.env.PLAYWRIGHT_CHANNEL;',
  'const pinnedChromePath = process.env.PLAYWRIGHT_CHROME_PATH;',
  'const ci = isCi(process.env);',
  "const usePinnedChromePath = Boolean(pinnedChromePath) && (ci || !configuredChannel || configuredChannel === 'chrome');",
  'const useChromeForTestingFallback = !usePinnedChromePath && (ci || !configuredChannel);',
  'const browserSelection = usePinnedChromePath',
  '  ? { launchOptions: { executablePath: pinnedChromePath } }',
  '  : useChromeForTestingFallback',
  '    ? { launchOptions: { executablePath: getChromeForTestingExecutablePath() } }',
  "    : { channel: configuredChannel ?? 'chrome' };",
].join('\n');

function countMatches(source, expression) {
  return [...source.matchAll(expression)].length;
}

function countSubstring(source, needle) {
  return source.split(needle).length - 1;
}

function findMatchingDelimiter(source, start) {
  const expectedClosers = { '(': ')', '[': ']', '{': '}' };
  const opening = source[start];
  if (!expectedClosers[opening]) throw new Error('Expected a Playwright config delimiter');

  const stack = [expectedClosers[opening]];
  let quote = null;
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];

    if (quote) {
      if (character === '\\') {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (character === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (character === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      if (commentEnd < 0) throw new Error('Unterminated comment in Playwright config');
      index = commentEnd + 1;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
      continue;
    }
    if (expectedClosers[character]) {
      stack.push(expectedClosers[character]);
      continue;
    }
    if (character === ')' || character === ']' || character === '}') {
      if (stack.pop() !== character) throw new Error('Mismatched delimiters in Playwright config');
      if (stack.length === 0) return index;
    }
  }

  throw new Error('Unterminated project list or object in Playwright config');
}

function skipTrivia(source, start, end) {
  let index = start;
  while (index < end) {
    if (/\s/.test(source[index]) || source[index] === ',') {
      index += 1;
      continue;
    }
    if (source[index] === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < end && source[index] !== '\n') index += 1;
      continue;
    }
    if (source[index] === '/' && source[index + 1] === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      if (commentEnd < 0 || commentEnd >= end) throw new Error('Unterminated comment in Playwright project list');
      index = commentEnd + 2;
      continue;
    }
    break;
  }
  return index;
}

function readProjectObjects(source) {
  const declarations = [...source.matchAll(PROJECTS_DECLARATION)];
  if (declarations.length !== 1) {
    throw new Error(
      `Expected one static Playwright projects list, found ${declarations.length}; refusing to run unpinned`
    );
  }

  const arrayStart = source.lastIndexOf('[', declarations[0].index + declarations[0][0].length - 1);
  const arrayEnd = findMatchingDelimiter(source, arrayStart);
  const projects = [];
  let index = arrayStart + 1;

  while ((index = skipTrivia(source, index, arrayEnd)) < arrayEnd) {
    if (source[index] !== '{') {
      throw new Error('Playwright projects list must contain static project objects; refusing to run unpinned');
    }
    const objectEnd = findMatchingDelimiter(source, index);
    if (objectEnd >= arrayEnd) throw new Error('Project object escaped the projects list; refusing to run unpinned');
    projects.push({ start: index, end: objectEnd + 1, source: source.slice(index, objectEnd + 1) });
    index = objectEnd + 1;
  }

  return projects;
}

function readProjectUse(projectSource) {
  const declarations = [...projectSource.matchAll(/^[ \t]*use\s*:\s*\{/gm)];
  if (declarations.length !== 1) {
    throw new Error(`Expected one static project use object, found ${declarations.length}; refusing to run unpinned`);
  }
  const objectStart = declarations[0].index + declarations[0][0].lastIndexOf('{');
  const objectEnd = findMatchingDelimiter(projectSource, objectStart);
  return projectSource.slice(objectStart, objectEnd + 1);
}

function readChromeProjects(source) {
  const projects = readProjectObjects(source);
  const chromeProjects = [];

  for (const project of projects) {
    const names = [...project.source.matchAll(/^\s*name\s*:\s*(['"])([^'"]+)\1\s*,?\s*$/gm)];
    if (names.length !== 1) throw new Error('Every project must have one explicit name; refusing to run unpinned');
    const name = names[0][2];
    if (!SUPPORTED_CHROME_PROJECT_NAMES.has(name)) {
      throw new Error(`Unsupported Playwright project "${name}"; refusing to run unpinned`);
    }
    chromeProjects.push({ ...project, name, use: readProjectUse(project.source) });
  }

  const names = chromeProjects.map(({ name }) => name);
  if (
    names.length < 1 ||
    names.length > 2 ||
    new Set(names).size !== names.length ||
    !names.includes('Google Chrome') ||
    chromeProjects.length !== projects.length
  ) {
    throw new Error('Expected one or two uniquely named Google Chrome projects; refusing to run unpinned');
  }
  return chromeProjects;
}

function projectCanOverridePinnedSelection(project) {
  const selection = '...browserSelection,';
  const selectionIndex = project.use.indexOf(selection);
  if (selectionIndex < 0) return true;

  const remainder = project.use.slice(selectionIndex + selection.length);
  return /\blaunchOptions\s*:/.test(project.use) || /^\s*\.\.\./m.test(remainder) || /^\s*channel\s*:/m.test(remainder);
}

function validatePinnedConfig(source) {
  const normalized = source.replace(/\r\n/g, '\n');
  const chromeProjects = readChromeProjects(source);
  const selectionBlockCount =
    countSubstring(normalized, SELECTION_BLOCK) + countSubstring(normalized, PINNED_CHROME_SELECTION_BLOCK);
  const declarationsValid =
    countMatches(source, CONFIGURED_CHANNEL_DECLARATION) === 1 &&
    countMatches(source, PINNED_PATH_DECLARATION) === 1 &&
    countMatches(source, BROWSER_SELECTION_DECLARATION) === 1 &&
    selectionBlockCount === 1;
  const projectsValid = chromeProjects.every(
    (project) =>
      countMatches(project.use, BROWSER_SELECTION_SPREAD) === 1 &&
      countMatches(project.use, LEGACY_CHANNEL) === 0 &&
      !projectCanOverridePinnedSelection(project)
  );

  if (
    !declarationsValid ||
    !projectsValid ||
    countMatches(source, BROWSER_SELECTION_SPREAD) !== chromeProjects.length ||
    countMatches(source, LEGACY_CHANNEL) !== 0
  ) {
    throw new Error('Playwright config has a partial or unsupported pinned-browser override; refusing to run unpinned');
  }
}

export function pinPlaywrightBrowserConfig(source) {
  if (typeof source !== 'string') throw new TypeError('Playwright config source must be a string');

  const chromeProjects = readChromeProjects(source);
  const hasPinMarkers = /\b(?:configuredChannel|pinnedChromePath|browserSelection)\b/.test(source);
  if (hasPinMarkers) {
    validatePinnedConfig(source);
    return source;
  }

  const legacyChannelCount = countMatches(source, LEGACY_CHANNEL);
  const projectsHaveLegacyChannels = chromeProjects.every((project) => countMatches(project.use, LEGACY_CHANNEL) === 1);
  if (
    legacyChannelCount !== chromeProjects.length ||
    !projectsHaveLegacyChannels ||
    countMatches(source, BROWSER_SELECTION_SPREAD) !== 0
  ) {
    throw new Error(
      `Expected one legacy channel declaration in each of ${chromeProjects.length} Chrome projects; refusing to run unpinned`
    );
  }

  const markerCount = countMatches(source, TEST_BASE_URL_DECLARATION);
  if (markerCount !== 1) {
    throw new Error(`Expected one Playwright config insertion point, found ${markerCount}; refusing to run unpinned`);
  }

  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const withBrowserSelection = source.replace(
    TEST_BASE_URL_DECLARATION,
    (marker) => `${marker}${SELECTION_BLOCK.replaceAll('\n', newline)}${newline}`
  );
  let replacedChannels = 0;
  const pinned = withBrowserSelection.replace(LEGACY_CHANNEL, (_match, indentation, carriageReturn) => {
    replacedChannels += 1;
    return `${indentation}...browserSelection,${carriageReturn}`;
  });

  if (replacedChannels !== chromeProjects.length) {
    throw new Error('Could not pin every Chrome project; refusing to run unpinned');
  }
  validatePinnedConfig(pinned);
  return pinned;
}

export function assertPinnedProjectExecutables(projects, expectedPath) {
  if (!Array.isArray(projects) || projects.length === 0) {
    throw new Error('Resolved Playwright config has no projects; refusing to run unpinned');
  }
  if (typeof expectedPath !== 'string' || !path.isAbsolute(expectedPath)) {
    throw new Error('PLAYWRIGHT_CHROME_PATH must be an absolute path');
  }

  const expected = path.resolve(expectedPath);
  for (const project of projects) {
    const name = project?.project?.name ?? '<unnamed>';
    const executablePath = project?.project?.use?.launchOptions?.executablePath;
    if (typeof executablePath !== 'string' || path.resolve(executablePath) !== expected) {
      throw new Error(`Resolved Playwright project "${name}" does not use the pinned Chrome executable`);
    }
  }
}

function resolvePaths() {
  const configPath = path.resolve(process.env.PLAYWRIGHT_CONFIG_FILE ?? 'playwright.config.ts');
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp || !path.isAbsolute(runnerTemp)) throw new Error('RUNNER_TEMP must be an absolute path');
  const backupPath = path.join(runnerTemp, 'playwright.config.pipeline-pin-backup');
  const relativeBackup = path.relative(process.cwd(), backupPath);
  if (
    relativeBackup === '' ||
    (relativeBackup !== '..' && !relativeBackup.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeBackup))
  ) {
    throw new Error('Playwright config backup must stay outside the checked-out source');
  }
  return { configPath, backupPath };
}

function replaceConfigDirectoryEntry(destinationPath, writeTemporaryFile) {
  const temporaryPath = path.join(path.dirname(destinationPath), `.playwright-config-${randomUUID()}.tmp`);
  try {
    writeTemporaryFile(temporaryPath);
    renameSync(temporaryPath, destinationPath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function replaceConfigFromFile(sourcePath, destinationPath) {
  replaceConfigDirectoryEntry(destinationPath, (temporaryPath) => {
    copyFileSync(sourcePath, temporaryPath, constants.COPYFILE_EXCL);
  });
}

function replaceConfigFromText(contents, destinationPath) {
  replaceConfigDirectoryEntry(destinationPath, (temporaryPath) => {
    writeFileSync(temporaryPath, contents, { encoding: 'utf8', flag: 'wx' });
  });
}

function applyPinnedConfig() {
  const { configPath, backupPath } = resolvePaths();
  if (existsSync(backupPath)) throw new Error('A Playwright config backup already exists');
  const configStat = lstatSync(configPath);
  if (!configStat.isFile() || configStat.isSymbolicLink()) {
    throw new Error('Checked-out Playwright config must be a regular file');
  }
  const original = readFileSync(configPath, 'utf8');
  const pinned = pinPlaywrightBrowserConfig(original);

  copyFileSync(configPath, backupPath, constants.COPYFILE_EXCL);
  try {
    if (pinned !== original) replaceConfigFromText(pinned, configPath);
  } catch (error) {
    replaceConfigFromFile(backupPath, configPath);
    rmSync(backupPath);
    throw error;
  }
  process.stdout.write(
    pinned === original
      ? 'Playwright config already uses the pinned browser.\n'
      : 'Applied trusted pinned-browser override.\n'
  );
}

function restoreConfig() {
  const { configPath, backupPath } = resolvePaths();
  if (!existsSync(backupPath)) {
    process.stdout.write('No temporary Playwright config backup to restore.\n');
    return;
  }
  replaceConfigFromFile(backupPath, configPath);
  rmSync(backupPath);
  process.stdout.write('Restored the checked-out Playwright config.\n');
}

async function verifyResolvedBrowser() {
  const { configPath } = resolvePaths();
  const expectedPath = process.env.PLAYWRIGHT_CHROME_PATH;
  if (!expectedPath || !path.isAbsolute(expectedPath)) {
    throw new Error('PLAYWRIGHT_CHROME_PATH must be an absolute path');
  }

  const requireFromCheckout = createRequire(path.join(process.cwd(), 'package.json'));
  const { configLoader } = requireFromCheckout('playwright/lib/common');
  const resolvedConfig = await configLoader.loadConfigFromFile(configPath);
  assertPinnedProjectExecutables(resolvedConfig.projects, expectedPath);
  process.stdout.write(
    `Verified ${resolvedConfig.projects.length} resolved Playwright project(s) use pinned Chrome.\n`
  );
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'apply') return applyPinnedConfig();
  if (mode === 'restore') return restoreConfig();
  if (mode === 'verify') return verifyResolvedBrowser();
  throw new Error('Usage: node pin-playwright-browser-config.mjs <apply|restore|verify>');
}

// CI copies this file ALONE from the trusted workflow ref into $RUNNER_TEMP (sparse checkout of
// this one path), so it must import nothing but `node:` built-ins. That is why the entry-point
// check from scripts/lib/entrypoint.mjs (including its fallback) is inlined here: compare real paths on both sides, so a
// run through a symlinked directory still executes instead of exiting 0 having done nothing.
function isEntryPoint(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  let modulePath;
  try {
    modulePath = fileURLToPath(metaUrl);
    return realpathSync.native(argv1) === realpathSync.native(modulePath);
  } catch {
    // A URL that is not a local file cannot be the entry point.
    if (modulePath === undefined) return false;
    // Same fallback as scripts/lib/entrypoint.mjs: real-path resolution can fail on some Windows
    // volumes, and a silent exit 0 here would skip apply or verify without failing the step.
    const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
    return fold(path.resolve(argv1)) === fold(path.resolve(modulePath));
  }
}

if (isEntryPoint(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
