#!/usr/bin/env node

import { accessSync, constants, realpathSync, readdirSync, statSync } from 'node:fs';
import { readdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { readWindowsUserOpenRouterKey as readWindowsUserOpenRouterKeyFromHost } from './lib/openrouter-key-refresh.mjs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { join, resolve } from 'node:path';
import { resolveKiloCli, runKiloCompletion } from './lib/free-model-kilo.mjs';
import {
  freeModelProfile,
  isDisabledFreeModel,
  isNemotronModel,
  NEMOTRON_COOLDOWN_HOURS,
  MAX_FREE_COMPLETION_MAX_TOKENS as MAX_COMPLETION_TOKENS,
  MAX_FREE_COMPLETION_TIMEOUT_MS,
  modelStrengthRank,
  SOLAR_MINI_4_5_MODEL,
} from './lib/free-model-policy.mjs';
import { resolveCommandShim } from './lib/windows-command-shim.mjs';
import { terminateWindowsProcessTree } from './lib/windows-process-tree.mjs';
import { registerOpenCodeSignalCleanup } from './lib/opencode-signal-guard.mjs';
import { sanitizeForLogging, sanitizeErrorMessage, sanitizeErrorStack } from './lib/secrets.mjs';
import {
  activeQuarantineKeys,
  DEFAULT_QUARANTINE_FILE,
  isOperatorOnlyQuarantine,
  loadQuarantineState,
  loadQuarantineStateLocked,
  MAX_QUARANTINE_HOURS,
  quarantineKey,
  readQuarantineState,
  upsertQuarantine,
  withQuarantineWriteLock,
} from './lib/free-model-quarantine.mjs';
import {
  DEFAULT_POOL_STATE_FILE,
  getKiloCooldownUntil,
  isOpenRouterQuotaExhaustedToday,
  markKiloRateLimited,
  markOpenRouterQuotaExhausted,
  recordModelFailure,
} from './lib/free-model-pool-state.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
const KILO_MODELS = 'https://api.kilo.ai/api/gateway/models';
const OPENROUTER_MODELS = 'https://openrouter.ai/api/v1/models';
const OPENROUTER_CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_KEY_INFO = 'https://openrouter.ai/api/v1/key';
const OPENCODE_MODELS = 'https://opencode.ai/inference/v1/models';
const FREE_MODEL_PROJECT_ROOT = resolve(import.meta.dirname, '..');
const DEFAULT_WINDOWS_EXECUTABLE_EXTENSIONS = ['.com', '.exe', '.bat', '.cmd'];
const GROQ_MODELS = 'https://api.groq.com/openai/v1/models';
const GROQ_CHAT = 'https://api.groq.com/openai/v1/chat/completions';
export const CONTROL_PLANE_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS_PER_SOURCE = 3;
const MAX_OPENROUTER_RETRIES = 3;
const MAX_OPENROUTER_RETRY_AFTER_MS = 60_000;
const MAX_OPENCODE_RETRY_AFTER_MS = 60_000;
const SOLAR_MINI_TOKEN_RETRY_MULTIPLIER = 1.5;
const MAX_PROMPT_CHARS = 120_000;
const MAX_PROMPT_FILE_BYTES = 480 * 1024;
const MAX_OPENCODE_OUTPUT_BYTES = 1024 * 1024;
const MAX_OPENCODE_TIMEOUT_MS = MAX_FREE_COMPLETION_TIMEOUT_MS;
export const MAX_CATALOG_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_COMPLETION_RESPONSE_BYTES = 1024 * 1024;
const HTTP_DATE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const HTTP_SHORT_DAY_PATTERN = 'Mon|Tue|Wed|Thu|Fri|Sat|Sun';
const HTTP_LONG_DAY_PATTERN = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const HTTP_MONTH_PATTERN = '(?:' + HTTP_DATE_MONTHS.join('|') + ')';
const HTTP_WEEKDAY_NAMES = [
  ['Sun', 'Sunday'],
  ['Mon', 'Monday'],
  ['Tue', 'Tuesday'],
  ['Wed', 'Wednesday'],
  ['Thu', 'Thursday'],
  ['Fri', 'Friday'],
  ['Sat', 'Saturday'],
];
const IMF_FIXDATE_PATTERN = new RegExp(
  '^(?:' + HTTP_SHORT_DAY_PATTERN + '), (\\d{2}) (' + HTTP_MONTH_PATTERN + ') (\\d{4}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$'
);
const RFC850_DATE_PATTERN = new RegExp(
  '^(?:' + HTTP_LONG_DAY_PATTERN + '), (\\d{2})-(' + HTTP_MONTH_PATTERN + ')-(\\d{2}) (\\d{2}):(\\d{2}):(\\d{2}) GMT$'
);
const ASCTIME_DATE_PATTERN = new RegExp(
  '^(?:' +
    HTTP_SHORT_DAY_PATTERN +
    ') (' +
    HTTP_MONTH_PATTERN +
    ') (?:([0-9]{2})| ([0-9])) (\\d{2}):(\\d{2}):(\\d{2}) (\\d{4})$'
);
const DISABLED_MODEL_PREFIXES = ['poolside/laguna'];
const GROQ_FREE_MODEL = 'openai/gpt-oss-120b';
const PROVIDER_SOURCES = new Set(['kilo', 'openrouter', 'opencode', 'groq']);
const MODEL_ID_PATTERN = /^[A-Za-z0-9._/-]+(?::[A-Za-z0-9._-]+)?$/;
// These router IDs choose a concrete model only after the request may already be billed.
const UNPINNABLE_ROUTER_MODELS = new Set(['openrouter/free', 'openrouter/free:free']);

// Reject unknown override conditions instead of guessing whether a paid price applies.
const PRICING_OVERRIDE_CONDITIONS = new Set(['min_prompt_tokens', 'utc_days', 'utc_end', 'utc_start']);
const NON_PRICE_PRICING_FIELDS = new Set(['discount']);

const GROQ_KEY_DIR = join(homedir(), '.config', 'groq');
const GROQ_KEY_FILE_PATTERN = /^api_key(_.*)?$/;
export const GROQ_KEY_FILE_MAX_BYTES = 256;
export const MAX_GROQ_KEYS = 8;

const GROQ_KEY_PROBE_CACHE = join(homedir(), '.cache', 'ph', 'groq-key-probe.json');
const GROQ_KEY_PROBE_TTL_MS = 60 * 60 * 1000;

const OPENCODE_RUNTIME_ENV_KEYS = [
  'PATH',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'NO_COLOR',
  'PROGRAMDATA',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
];

function increasedSolarMiniMaxTokens(maxTokens) {
  const increased = Math.min(Math.ceil(maxTokens * SOLAR_MINI_TOKEN_RETRY_MULTIPLIER), MAX_COMPLETION_TOKENS);
  return increased > maxTokens ? increased : null;
}

function canonicalPath(candidate, pathApi) {
  const absolute = pathApi.resolve(candidate);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function environmentValue(environment, name, platform) {
  let value = environment[name];
  if (platform === 'win32' && typeof value !== 'string') {
    const key = Object.keys(environment)
      .sort()
      .find((candidate) => candidate.toUpperCase() === name.toUpperCase());
    value = key === undefined ? undefined : environment[key];
  }
  return typeof value === 'string' ? value : undefined;
}

function pathIsWithin(root, candidate, pathApi, platform) {
  const normalizedRoot = pathApi.resolve(root);
  const normalizedCandidate = pathApi.resolve(candidate);
  const comparedRoot = platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot;
  const comparedCandidate = platform === 'win32' ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const relative = pathApi.relative(comparedRoot, comparedCandidate);
  return (
    relative === '' || (!pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`))
  );
}

function isAncestorNodeModulesBin(directory, projectRoot, pathApi, platform) {
  if (pathApi.basename(directory).toLowerCase() !== '.bin') return false;
  const nodeModules = pathApi.dirname(directory);
  if (pathApi.basename(nodeModules).toLowerCase() !== 'node_modules') return false;
  return pathIsWithin(pathApi.dirname(nodeModules), projectRoot, pathApi, platform);
}

function pathComparisonKey(candidate, platform) {
  return platform === 'win32' ? candidate.toLowerCase() : candidate;
}

function windowsExecutableExtensions(command, environment, pathApi) {
  const allowed = new Set(DEFAULT_WINDOWS_EXECUTABLE_EXTENSIONS);
  const commandExtension = pathApi.extname(command).toLowerCase();
  if (commandExtension) return allowed.has(commandExtension) ? [''] : [];
  const configured =
    environmentValue(environment, 'PATHEXT', 'win32') || DEFAULT_WINDOWS_EXECUTABLE_EXTENSIONS.join(';');
  return configured
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`))
    .filter((extension) => allowed.has(extension));
}

function resolveExplicitOpenCodePath(command, environment, cwd, pathApi, platform) {
  const resolved = pathApi.resolve(cwd, command);
  if (platform === 'win32' && pathApi.extname(resolved)) return resolved;
  const candidates =
    platform === 'win32'
      ? windowsExecutableExtensions(resolved, environment, pathApi).map((extension) => `${resolved}${extension}`)
      : [resolved];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing and inaccessible explicit candidates are skipped.
    }
  }
  return null;
}

function missingPathError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function excludedOpenCodePaths(projectRoot, pathApi, platform) {
  const directories = [];
  const executables = new Set();
  let complete = true;
  let ancestor = pathApi.resolve(projectRoot);
  while (true) {
    const bin = pathApi.join(ancestor, 'node_modules', '.bin');
    let binStat;
    try {
      binStat = statSync(bin);
    } catch (error) {
      if (!missingPathError(error)) complete = false;
    }
    if (binStat?.isDirectory()) {
      try {
        const canonicalBin = realpathSync.native(bin);
        directories.push(canonicalBin);
        for (const entry of readdirSync(bin)) {
          const candidate = pathApi.join(bin, entry);
          try {
            const stat = statSync(candidate);
            if (stat.isFile()) {
              executables.add(pathComparisonKey(realpathSync.native(candidate), platform));
            }
          } catch (error) {
            if (!missingPathError(error)) complete = false;
          }
        }
      } catch {
        // If an ancestor bin cannot be inspected, bare lookup must fail closed.
        complete = false;
      }
    }
    const parent = pathApi.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return { directories, executables, complete };
}

function openCodeProjectRoots(cwd, projectRoot, pathApi, platform) {
  const roots = new Map();
  for (const candidate of [projectRoot, cwd]) {
    const resolved = pathApi.resolve(candidate);
    for (const root of [resolved, canonicalPath(resolved, pathApi)]) {
      roots.set(pathComparisonKey(root, platform), root);
    }
  }
  return [...roots.values()];
}

function excludedOpenCodePathsForRoots(projectRoots, pathApi, platform) {
  const directories = [];
  const executables = new Set();
  let complete = true;
  for (const projectRoot of projectRoots) {
    const current = excludedOpenCodePaths(projectRoot, pathApi, platform);
    directories.push(...current.directories);
    for (const executable of current.executables) executables.add(executable);
    complete &&= current.complete;
  }
  return { directories, executables, complete };
}

function isExcludedOpenCodePath(candidate, excluded, pathApi, platform) {
  if (excluded.executables.has(pathComparisonKey(candidate, platform))) return true;
  return excluded.directories.some((directory) => pathIsWithin(directory, candidate, pathApi, platform));
}

function filterOpenCodePathWithExclusions(
  pathValue,
  { cwd = process.cwd(), projectRoot = FREE_MODEL_PROJECT_ROOT, platform = process.platform },
  excluded
) {
  if (typeof pathValue !== 'string') return undefined;
  const pathApi = platform === 'win32' ? path.win32 : path;
  const pathDelimiter = pathApi.delimiter;
  const projectRoots = openCodeProjectRoots(cwd, projectRoot, pathApi, platform);
  const canonicalRoots = projectRoots.map((root) => canonicalPath(root, pathApi));
  const unique = new Set();
  const trusted = [];
  for (const entry of pathValue.split(pathDelimiter)) {
    const directory = pathApi.resolve(cwd, entry || '.');
    // Exclude lexical project paths even when a repository-owned symlink points
    // outside either checkout. Also check the resolved target to catch aliases
    // that point into a protected checkout from an external PATH entry.
    if (
      projectRoots.some(
        (root) =>
          pathIsWithin(root, directory, pathApi, platform) ||
          isAncestorNodeModulesBin(directory, root, pathApi, platform)
      )
    ) {
      continue;
    }
    let canonical;
    try {
      canonical = realpathSync.native(directory);
      if (!statSync(canonical).isDirectory()) continue;
    } catch {
      // Do not forward missing paths or aliases that could resolve later.
      continue;
    }
    if (
      canonicalRoots.some(
        (root) =>
          pathIsWithin(root, canonical, pathApi, platform) ||
          isAncestorNodeModulesBin(canonical, root, pathApi, platform)
      ) ||
      isExcludedOpenCodePath(canonical, excluded, pathApi, platform) ||
      canonical.includes(pathDelimiter)
    ) {
      continue;
    }
    const key = pathComparisonKey(canonical, platform);
    if (unique.has(key)) continue;
    unique.add(key);
    trusted.push(canonical);
  }
  return trusted.join(pathDelimiter);
}

export function filterOpenCodePath(
  pathValue,
  { cwd = process.cwd(), projectRoot = FREE_MODEL_PROJECT_ROOT, platform = process.platform } = {}
) {
  if (typeof pathValue !== 'string') return undefined;
  const pathApi = platform === 'win32' ? path.win32 : path;
  const projectRoots = openCodeProjectRoots(cwd, projectRoot, pathApi, platform);
  const excluded = excludedOpenCodePathsForRoots(projectRoots, pathApi, platform);
  if (!excluded.complete) return '';
  return filterOpenCodePathWithExclusions(pathValue, { cwd, projectRoot, platform }, excluded);
}

export function resolveOpenCodeCommand(
  command,
  {
    environment = process.env,
    cwd = process.cwd(),
    projectRoot = FREE_MODEL_PROJECT_ROOT,
    platform = process.platform,
  } = {}
) {
  if (typeof command !== 'string' || command.length === 0) return null;
  const pathApi = platform === 'win32' ? path.win32 : path;
  if (pathApi.isAbsolute(command)) {
    return resolveExplicitOpenCodePath(command, environment, cwd, pathApi, platform);
  }
  const containsPath =
    command.includes(pathApi.sep) || (platform === 'win32' && (command.includes('/') || /^[a-z]:/iu.test(command)));
  if (containsPath) return resolveExplicitOpenCodePath(command, environment, cwd, pathApi, platform);

  const callerPath = environmentValue(environment, 'PATH', platform);
  if (typeof callerPath !== 'string' || callerPath.length === 0) return null;
  const projectRoots = openCodeProjectRoots(cwd, projectRoot, pathApi, platform);
  const excluded = excludedOpenCodePathsForRoots(projectRoots, pathApi, platform);
  if (!excluded.complete) return null;
  const searchPath = filterOpenCodePathWithExclusions(callerPath, { cwd, projectRoot, platform }, excluded);
  if (!searchPath) return null;
  const extensions = platform === 'win32' ? windowsExecutableExtensions(command, environment, pathApi) : [''];
  const candidates = extensions.map((extension) => `${command}${extension}`);
  const canonicalRoots = projectRoots.map((root) => canonicalPath(root, pathApi));
  for (const directory of searchPath.split(pathApi.delimiter)) {
    for (const candidateName of candidates) {
      const candidate = pathApi.join(directory, candidateName);
      try {
        const candidateStat = statSync(candidate);
        if (!candidateStat.isFile()) continue;
        // A hard link to any protected project file can live outside the tree,
        // so path checks cannot identify an existing alias. Reject multiply
        // linked PATH candidates without a recursive project scan. This does
        // not pin the inode through spawn against concurrent filesystem writes.
        if (!Number.isSafeInteger(candidateStat.nlink) || candidateStat.nlink !== 1) continue;
        const canonical = realpathSync.native(candidate);
        if (
          canonicalRoots.some(
            (root) =>
              pathIsWithin(root, canonical, pathApi, platform) ||
              isAncestorNodeModulesBin(pathApi.dirname(canonical), root, pathApi, platform)
          )
        ) {
          continue;
        }
        if (isExcludedOpenCodePath(canonical, excluded, pathApi, platform)) continue;
        if (platform !== 'win32') accessSync(canonical, constants.X_OK);
        // The Windows shim uses the filename extension to choose between
        // CreateProcess and cmd.exe. Reject aliases whose target would change
        // that dispatch, then pass only the canonical target to avoid following
        // a mutable PATH symlink again after validation.
        if (
          platform === 'win32' &&
          pathApi.extname(candidate).toLowerCase() !== pathApi.extname(canonical).toLowerCase()
        ) {
          continue;
        }
        return canonical;
      } catch {
        // A missing, unreadable, or non-executable PATH entry is not a candidate.
      }
    }
  }
  return null;
}

function opencodeRuntimeEnvironment(environment, isolatedHome, platform, callerCwd) {
  const runtime = Object.fromEntries(
    OPENCODE_RUNTIME_ENV_KEYS.flatMap((key) => {
      const value = environmentValue(environment, key, platform);
      return typeof value === 'string' ? [[key, value]] : [];
    })
  );
  if (typeof runtime.PATH === 'string') {
    runtime.PATH = filterOpenCodePath(runtime.PATH, {
      cwd: callerCwd,
      projectRoot: FREE_MODEL_PROJECT_ROOT,
      platform,
    });
  }
  return {
    ...runtime,
    HOME: isolatedHome,
    XDG_CONFIG_HOME: join(isolatedHome, 'xdg-config'),
    XDG_DATA_HOME: join(isolatedHome, 'xdg-data'),
    XDG_CACHE_HOME: join(isolatedHome, 'xdg-cache'),
    ...(platform === 'win32'
      ? {
          USERPROFILE: isolatedHome,
          APPDATA: join(isolatedHome, 'AppData', 'Roaming'),
          LOCALAPPDATA: join(isolatedHome, 'AppData', 'Local'),
        }
      : {}),
  };
}

async function loadGroqKeyProbeCache() {
  const { readFile } = await import('node:fs/promises');
  try {
    const content = await readFile(GROQ_KEY_PROBE_CACHE, 'utf8');
    return JSON.parse(content);
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
}

async function saveGroqKeyProbeCache(cache) {
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(GROQ_KEY_PROBE_CACHE.replace(/\/[^/]+$/, ''), { recursive: true });
  await writeFile(GROQ_KEY_PROBE_CACHE, JSON.stringify(cache, null, 2), 'utf8');
}

export function normalizeGroqKeys(groqApiKey, groqApiKeys) {
  const fromExplicit = Array.isArray(groqApiKeys) ? groqApiKeys.filter(Boolean) : [];
  if (fromExplicit.length > 0) return fromExplicit.slice(0, MAX_GROQ_KEYS);
  if (groqApiKey) return [groqApiKey];
  return [];
}

export async function discoverGroqKeyFiles(dir = GROQ_KEY_DIR) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && GROQ_KEY_FILE_PATTERN.test(entry.name))
    .map((entry) => join(dir, entry.name))
    .sort();
}

export async function loadGroqKeyFromFile(filePath) {
  const handle = await open(filePath, 'r');
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error('Groq key path is not a regular file');
    if (metadata.size > GROQ_KEY_FILE_MAX_BYTES) {
      throw new Error(`Groq key file exceeds ${GROQ_KEY_FILE_MAX_BYTES} bytes`);
    }
    const buffer = Buffer.alloc(GROQ_KEY_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const key = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)).trim();
    if (key.length === 0) throw new Error('Groq key file is empty');
    return key;
  } finally {
    await handle.close();
  }
}

export async function probeGroqKey({ fetchImpl = fetch, groqApiKey, timeoutMs = CONTROL_PLANE_TIMEOUT_MS } = {}) {
  if (!groqApiKey) return { ok: false, reason: 'no_key' };
  let response;
  try {
    response = await fetchImpl(GROQ_MODELS, {
      headers: { Authorization: `Bearer ${groqApiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, reason: 'network_error', detail: error.message };
  }
  if (!response.ok) {
    await discardResponseBody(response);
    return { ok: false, reason: `http_${response.status}` };
  }
  try {
    await readBoundedJson(response, MAX_CATALOG_RESPONSE_BYTES, 'Groq catalog');
  } catch (error) {
    return { ok: false, reason: 'parse_error', detail: error.message };
  }
  return { ok: true, reason: 'ok' };
}

export async function probeGroqKeys({
  fetchImpl = fetch,
  keyDir = GROQ_KEY_DIR,
  timeoutMs = CONTROL_PLANE_TIMEOUT_MS,
} = {}) {
  const files = await discoverGroqKeyFiles(keyDir);
  const cache = await loadGroqKeyProbeCache();
  const results = [];
  for (const file of files) {
    const cached = cache[file];
    if (cached && cached.ok && Date.now() - new Date(cached.probedAt).getTime() < GROQ_KEY_PROBE_TTL_MS) {
      results.push({ keyFile: file, ...cached });
      continue;
    }
    let key;
    try {
      key = await loadGroqKeyFromFile(file);
    } catch (error) {
      results.push({ keyFile: file, ok: false, reason: 'file_error', detail: error.message });
      continue;
    }
    const probe = await probeGroqKey({ fetchImpl, groqApiKey: key, timeoutMs });
    const result = { keyFile: file, ...probe, probedAt: new Date().toISOString() };
    results.push(result);
    cache[file] = result;
  }
  await saveGroqKeyProbeCache(cache);
  return results;
}

async function discardResponseBody(response) {
  try {
    await response.body?.cancel?.();
  } catch {
    // The response is being abandoned; cancellation failures do not change the decision.
  }
}

async function readBoundedJson(response, maxBytes, label) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('JSON response byte limit must be positive');
  const declaredLength = response.headers?.get?.('content-length');
  if (/^\d+$/.test(declaredLength ?? '') && Number(declaredLength) > maxBytes) {
    await discardResponseBody(response);
    throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
  }
  if (typeof response.body?.getReader !== 'function') throw new Error(`${label} has no readable response body`);

  const reader = response.body.getReader();
  const chunks = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!ArrayBuffer.isView(value)) throw new Error(`${label} stream must contain byte chunks`);
      const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      if (chunk.byteLength > maxBytes - byteLength) throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
      chunks.push(chunk);
      byteLength += chunk.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }

  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

export function zeroPriced(pricing) {
  if (!isExactZero(pricing?.prompt) || !isExactZero(pricing?.completion)) return false;
  if (
    Object.entries(pricing).some(
      ([field, value]) => field !== 'overrides' && !NON_PRICE_PRICING_FIELDS.has(field) && !isExactZero(value)
    )
  ) {
    return false;
  }
  if (pricing.overrides === undefined) return true;
  if (!Array.isArray(pricing.overrides)) return false;
  return pricing.overrides.every(
    (override) =>
      override &&
      typeof override === 'object' &&
      !Array.isArray(override) &&
      Object.entries(override).every(
        ([field, value]) =>
          PRICING_OVERRIDE_CONDITIONS.has(field) || NON_PRICE_PRICING_FIELDS.has(field) || isExactZero(value)
      )
  );
}

function isExactZero(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value === 0;
  // Decimal strings are accepted only when every digit is zero, without float rounding.
  return typeof value === 'string' && /^0+(?:\.0+)?$/.test(value);
}

export function catalogCandidates(source, data, quarantinedKeys = new Set()) {
  const rows = Array.isArray(data) ? data : (data?.data ?? []);
  const candidates = rows
    .filter((row) => {
      if (typeof row?.id !== 'string' || row.id.length === 0) return false;
      if (isDisabledFreeModel(row.id, row.name)) return false;
      if (DISABLED_MODEL_PREFIXES.some((prefix) => row.id.toLowerCase().startsWith(prefix))) return false;
      if (quarantinedKeys.has(quarantineKey(source, row.id))) return false;
      if (UNPINNABLE_ROUTER_MODELS.has(row.id)) return false;
      // OpenCode's catalog has no price fields; only provider-owned -free IDs qualify.
      if (source === 'opencode') {
        return row.owned_by === 'opencode' && (row.id.endsWith('-free') || row.id === SOLAR_MINI_4_5_MODEL);
      }
      // Groq's model catalog does not expose pricing. Routing is additionally
      // gated by an explicit free-plan opt-in before this catalog is requested.
      if (source === 'groq') return row.id === GROQ_FREE_MODEL;
      if (!zeroPriced(row.pricing)) return false;
      if (source === 'openrouter') return row.id.endsWith(':free');
      return source === 'kilo' && (row.isFree === true || row.id.endsWith(':free'));
    })
    .map((row) => ({
      source,
      model: row.id,
      name: row.name ?? row.id,
      ...(source === 'opencode' && row.id === SOLAR_MINI_4_5_MODEL ? { providerOwned: true } : {}),
    }));
  return candidates;
}

export function orderFreeModelRoutes(candidates) {
  const sourcePreference = ['kilo', 'openrouter', 'opencode', 'groq'];
  const byStrength = new Map();
  for (const candidate of candidates) {
    if (isDisabledFreeModel(candidate.model, candidate.name)) continue;
    const rank = modelStrengthRank(candidate.model);
    const bySource = byStrength.get(rank) ?? new Map();
    const sourceCandidates = bySource.get(candidate.source) ?? [];
    sourceCandidates.push(candidate);
    bySource.set(candidate.source, sourceCandidates);
    byStrength.set(rank, bySource);
  }

  const ordered = [];
  for (const rank of [...byStrength.keys()].sort((left, right) => left - right)) {
    const bySource = byStrength.get(rank);
    const sources = [
      ...sourcePreference,
      ...[...bySource.keys()].filter((source) => !sourcePreference.includes(source)),
    ];
    const positions = new Map(sources.map((source) => [source, 0]));
    let remaining = [...bySource.values()].reduce((count, rows) => count + rows.length, 0);
    while (remaining > 0) {
      for (const source of sources) {
        const rows = bySource.get(source);
        const position = positions.get(source);
        if (!rows || position >= rows.length) continue;
        ordered.push(rows[position]);
        positions.set(source, position + 1);
        remaining -= 1;
      }
    }
  }
  return ordered;
}

export async function loadCatalogs({
  fetchImpl = fetch,
  provider,
  openRouterKey = process.env.OPENROUTER_API_KEY,
  groqApiKey = process.env.GROQ_API_KEY,
  groqApiKeys = process.env.GROQ_API_KEYS
    ? process.env.GROQ_API_KEYS.split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : [],
  includeOpenRouterCatalog = false,
  includeGroq = false,
  quarantineFile = DEFAULT_QUARANTINE_FILE,
  initializeLegacyQuarantine = false,
  onCatalogError = () => {},
} = {}) {
  if (provider !== undefined && !PROVIDER_SOURCES.has(provider)) {
    throw new Error('Unsupported provider: ' + provider);
  }
  const groqKeys = normalizeGroqKeys(groqApiKey, groqApiKeys);
  const quarantineState = initializeLegacyQuarantine
    ? await loadQuarantineState(quarantineFile)
    : await readQuarantineState(quarantineFile);
  const quarantinedKeys = activeQuarantineKeys(quarantineState);
  const sources = [
    { source: 'opencode', url: OPENCODE_MODELS },
    { source: 'kilo', url: KILO_MODELS },
  ];
  if (openRouterKey || includeOpenRouterCatalog) sources.push({ source: 'openrouter', url: OPENROUTER_MODELS });
  if (groqKeys.length > 0 || includeGroq) sources.push({ source: 'groq', url: GROQ_MODELS, groqKeys });
  const selectedSources = provider === undefined ? sources : sources.filter((entry) => entry.source === provider);
  const results = await Promise.allSettled(
    selectedSources.map(async ({ source, url, groqKeys: sourceGroqKeys }) => {
      const headers = {};
      if (source === 'openrouter' && openRouterKey) headers.Authorization = `Bearer ${openRouterKey}`;
      if (source === 'groq' && sourceGroqKeys && sourceGroqKeys.length > 0) {
        let groqResponse;
        let lastGroqError = '';
        for (const key of sourceGroqKeys) {
          try {
            const attempt = await fetchImpl(url, {
              headers: { Authorization: `Bearer ${key}` },
              signal: AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS),
            });
            if (attempt.ok) {
              groqResponse = attempt;
              break;
            }
            await discardResponseBody(attempt);
            lastGroqError = `HTTP ${attempt.status}`;
          } catch (error) {
            lastGroqError = error.message;
          }
        }
        if (!groqResponse) throw new Error(`groq catalog failed for all keys: ${lastGroqError}`);
        return catalogCandidates(
          source,
          await readBoundedJson(groqResponse, MAX_CATALOG_RESPONSE_BYTES, `${source} catalog`),
          quarantinedKeys
        );
      }
      if (source === 'groq' && (!sourceGroqKeys || sourceGroqKeys.length === 0)) {
        const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS) });
        if (!response.ok) {
          await discardResponseBody(response);
          throw new Error(`${source} catalog returned HTTP ${response.status}`);
        }
        return catalogCandidates(
          source,
          await readBoundedJson(response, MAX_CATALOG_RESPONSE_BYTES, `${source} catalog`),
          quarantinedKeys
        );
      }
      const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS) });
      if (!response.ok) {
        await discardResponseBody(response);
        throw new Error(`${source} catalog returned HTTP ${response.status}`);
      }
      return catalogCandidates(
        source,
        await readBoundedJson(response, MAX_CATALOG_RESPONSE_BYTES, `${source} catalog`),
        quarantinedKeys
      );
    })
  );
  const candidates = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    onCatalogError(selectedSources[index].source, result.reason);
    return [];
  });
  return candidates;
}

export async function probeOpenRouterQuota({
  fetchImpl = fetch,
  openRouterKey,
  timeoutMs = CONTROL_PLANE_TIMEOUT_MS,
} = {}) {
  if (!openRouterKey) return { remaining: null, limit: null, used: null, reason: 'no_key' };
  let response;
  try {
    response = await fetchImpl(OPENROUTER_KEY_INFO, {
      headers: { Authorization: `Bearer ${openRouterKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { remaining: null, limit: null, used: null, reason: 'network_error', detail: error.message };
  }
  if (!response.ok) {
    await discardResponseBody(response);
    return { remaining: null, limit: null, used: null, reason: `http_${response.status}` };
  }
  let payload;
  try {
    payload = await readBoundedJson(response, MAX_CATALOG_RESPONSE_BYTES, 'OpenRouter key info');
  } catch (error) {
    return { remaining: null, limit: null, used: null, reason: 'parse_error', detail: error.message };
  }
  const info = payload?.data?.free_model_daily_requests;
  if (
    !info ||
    !Number.isSafeInteger(info.remaining) ||
    info.remaining < 0 ||
    !Number.isSafeInteger(info.limit) ||
    info.limit < 1 ||
    !Number.isSafeInteger(info.used) ||
    info.used < 0
  ) {
    return { remaining: null, limit: null, used: null, reason: 'invalid_payload' };
  }
  return { remaining: info.remaining, limit: info.limit, used: info.used, reason: 'ok' };
}

function retryAfterHint(response) {
  return response?.headers
    ?.get?.('retry-after')
    ?.replace(/[\r\n]/g, ' ')
    .slice(0, 100);
}

function utcHttpDateTimestamp(year, monthName, day, hour, minute, second) {
  const month = HTTP_DATE_MONTHS.indexOf(monthName);
  if (month < 0 || second > 60 || (second === 60 && (hour !== 23 || minute !== 59))) return null;

  const normalizedSecond = Math.min(second, 59);
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, normalizedSecond, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== normalizedSecond
  ) {
    return null;
  }
  return date.getTime() + (second === 60 ? 1000 : 0);
}

function httpDateWeekdayMatches(value, timestamp, second) {
  if (!Number.isFinite(timestamp)) return false;
  const commaIndex = value.indexOf(',');
  const spaceIndex = value.indexOf(' ');
  const weekday = value.slice(0, commaIndex >= 0 ? commaIndex : spaceIndex);
  const dateTimestamp = timestamp - (second === 60 ? 1000 : 0);
  return HTTP_WEEKDAY_NAMES[new Date(dateTimestamp).getUTCDay()]?.includes(weekday) ?? false;
}

function parseHttpDateTimestamp(value, now) {
  let match = value.match(IMF_FIXDATE_PATTERN);
  if (match) {
    const timestamp = utcHttpDateTimestamp(
      Number(match[3]),
      match[2],
      Number(match[1]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6])
    );
    return httpDateWeekdayMatches(match[0], timestamp, Number(match[6])) ? timestamp : null;
  }

  match = value.match(RFC850_DATE_PATTERN);
  if (match) {
    const currentYear = new Date(now).getUTCFullYear();
    const year = Math.floor(currentYear / 100) * 100 + Number(match[3]);
    const dateParts = [match[2], Number(match[1]), Number(match[4]), Number(match[5]), Number(match[6])];
    let retryAt = utcHttpDateTimestamp(year, ...dateParts);
    if (!Number.isFinite(retryAt)) return null;

    const fiftyYearsLater = new Date(now);
    fiftyYearsLater.setUTCFullYear(currentYear + 50);
    if (retryAt > fiftyYearsLater.getTime()) retryAt = utcHttpDateTimestamp(year - 100, ...dateParts);
    return httpDateWeekdayMatches(match[0], retryAt, dateParts[4]) ? retryAt : null;
  }

  match = value.match(ASCTIME_DATE_PATTERN);
  if (match) {
    const timestamp = utcHttpDateTimestamp(
      Number(match[7]),
      match[1],
      Number(match[2] ?? match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6])
    );
    return httpDateWeekdayMatches(match[0], timestamp, Number(match[6])) ? timestamp : null;
  }

  return undefined;
}

export function retryAfterDelayMs(response, now = Date.now()) {
  const value = response?.headers?.get?.('retry-after')?.trim();
  if (!value) return null;

  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    const delayMs = seconds * 1000;
    return Number.isSafeInteger(delayMs) ? delayMs : Number.MAX_SAFE_INTEGER;
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return null;

  const retryAt = parseHttpDateTimestamp(value, now);
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - now) : null;
}

function failureReason(response, payload) {
  const choiceError = Array.isArray(payload?.choices) ? payload.choices.find((choice) => choice?.error)?.error : null;
  const message = payload?.error?.message ?? choiceError?.message ?? payload?.message ?? '';
  const retryAfter = retryAfterHint(response);
  return `${response.status}${message ? `: ${message}` : ''}${retryAfter ? ` (Retry-After: ${retryAfter})` : ''}`;
}

function openRouterPlatformRemaining(response) {
  const value = response?.headers?.get?.('x-ratelimit-remaining');
  if (typeof value !== 'string' || value.trim() === '') return null;
  const remaining = Number(value);
  return Number.isFinite(remaining) && remaining >= 0 ? remaining : null;
}

function responseErrorObjects(payload) {
  const choiceErrors = Array.isArray(payload?.choices) ? payload.choices.map((choice) => choice?.error) : [];
  return [payload?.error, ...choiceErrors].filter(
    (error) => error && typeof error === 'object' && !Array.isArray(error)
  );
}

function openRouterLimitSources(payload) {
  return responseErrorObjects(payload)
    .map((error) => error?.metadata?.limit_source)
    .filter((source) => typeof source === 'string')
    .map((source) => source.trim().toLowerCase().replaceAll('-', '_'));
}

function normalizedOpenRouterErrorTypes(payload) {
  return responseErrorObjects(payload)
    .map((error) => error?.metadata?.error_type)
    .filter((errorType) => typeof errorType === 'string')
    .map((errorType) => errorType.trim().toLowerCase().replaceAll('-', '_'));
}

const OPENROUTER_TRANSIENT_ERROR_TYPES = new Set([
  'rate_limit_exceeded',
  'provider_overloaded',
  'provider_unavailable',
  'timeout',
]);
const OPENROUTER_TYPED_UPSTREAM_ERROR_TYPES = new Set(['provider_overloaded', 'provider_unavailable', 'timeout']);

function hasTransientOpenRouterProviderError(payload) {
  return normalizedOpenRouterErrorTypes(payload).some((errorType) => OPENROUTER_TRANSIENT_ERROR_TYPES.has(errorType));
}

function hasOpenRouterRateLimitError(payload) {
  return normalizedOpenRouterErrorTypes(payload).includes('rate_limit_exceeded');
}

function hasTypedOpenRouterUpstreamError(payload) {
  return normalizedOpenRouterErrorTypes(payload).some((errorType) =>
    OPENROUTER_TYPED_UPSTREAM_ERROR_TYPES.has(errorType)
  );
}

function hasUpstreamProviderMetadata(payload) {
  const metadata = responseErrorObjects(payload).map((error) => error.metadata);
  return metadata.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      (entry.provider_name || entry.provider || entry.upstream_provider || entry.provider_code)
  );
}

function isOpenRouterDailyQuotaError(payload) {
  const errors = responseErrorObjects(payload);
  if (openRouterLimitSources(payload).some((source) => source === 'openrouter_free_tier_daily')) return true;
  const code = errors
    .map((error) => error.code ?? error.type ?? '')
    .join(' ')
    .toLowerCase();
  const message = [...errors.map((error) => error.message), payload?.message].join(' ').toLowerCase();
  return (
    /free[-_ ]models[-_ ]per[-_ ]day|daily[-_ ]quota|daily.*limit/.test(code) ||
    /free model.*daily|daily.*free model|quota.*exhaust|daily.*limit/.test(message)
  );
}

function hasOpenRouterQuotaFailure(response, payload, finishReason) {
  if (response?.status !== 200) return false;
  const errors = responseErrorObjects(payload);
  const embeddedLimit =
    errors.length > 0 &&
    (isOpenRouterDailyQuotaError(payload) ||
      openRouterLimitSources(payload).some((source) => source.startsWith('openrouter_')));
  // Structured error metadata describes this completion; a zero remaining header alone does not invalidate a completed answer.
  const zeroPlatformRemainingOnIncompleteResponse =
    openRouterPlatformRemaining(response) === 0 && finishReason !== 'stop';
  return embeddedLimit || zeroPlatformRemainingOnIncompleteResponse;
}

function isModelAttributableOpenRouterFailure(response, payload) {
  const status = response?.status;
  if (isOpenRouterDailyQuotaError(payload)) return false;
  if (openRouterLimitSources(payload).some((source) => source.startsWith('openrouter_'))) return false;
  if (status === 200 && hasTransientOpenRouterProviderError(payload)) return true;
  if (!Number.isInteger(status) || status < 400 || status > 599 || status === 401 || status === 402) return false;
  if (status === 429) {
    const limitSources = openRouterLimitSources(payload);
    if (limitSources.includes('upstream_provider_shared_pool')) return true;
    const remaining = openRouterPlatformRemaining(response);
    if (remaining !== null) return remaining > 0;
    return hasUpstreamProviderMetadata(payload) || hasTransientOpenRouterProviderError(payload);
  }
  return status >= 500 && (hasUpstreamProviderMetadata(payload) || hasTypedOpenRouterUpstreamError(payload));
}

function retryAfterValueDelayMs(value, now = Date.now()) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return retryAfterDelayMs({ headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? value : null) } }, now);
}

function retryAfterMillisecondsValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const milliseconds = Number(value.trim());
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function openCodeHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const fromGetter = typeof headers.get === 'function' ? headers.get(name) : undefined;
  if (fromGetter !== undefined && fromGetter !== null) return fromGetter;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

function openCodeRetryDelayMs(metadata) {
  const delays = [
    retryAfterMillisecondsValue(metadata.retryAfterMs),
    retryAfterValueDelayMs(metadata.retryAfter),
  ].filter((delay) => delay !== null);
  return delays.length > 0 ? Math.max(...delays) : null;
}

function isExactZeroCost(cost) {
  if (typeof cost === 'number') return Number.isFinite(cost) && cost === 0;
  return typeof cost === 'string' && /^0+(?:\.0+)?$/.test(cost.trim());
}

function openCodeReportedCosts(events) {
  return events.flatMap((event) =>
    [event?.part?.cost, event?.cost, event?.error?.cost].filter((cost) => cost !== undefined && cost !== null)
  );
}

function openCodeErrorMetadata(value) {
  if (!value || typeof value !== 'object') return {};
  const metadata = value.error && typeof value.error === 'object' ? value.error : value;
  const errorTypes = [
    metadata.type,
    metadata.code,
    metadata.errorType,
    value.errorType,
    value.error,
    value.type,
    value.code,
  ].filter((entry) => typeof entry === 'string');
  const errorType = errorTypes[0];
  const rawStatus = metadata.status ?? metadata.statusCode ?? value.status ?? value.statusCode;
  const status =
    Number.isInteger(Number(rawStatus)) && Number(rawStatus) >= 100 && Number(rawStatus) <= 599
      ? Number(rawStatus)
      : null;
  const headerSources = [metadata.responseHeaders, value.responseHeaders, metadata.headers, value.headers];
  const retryAfter =
    metadata.retryAfter ??
    metadata.retry_after ??
    value.retryAfter ??
    value.retry_after ??
    headerSources.map((headers) => openCodeHeaderValue(headers, 'retry-after')).find((entry) => entry != null) ??
    null;
  const retryAfterMsValues = [
    metadata.retryAfterMs,
    metadata.retry_after_ms,
    metadata['retry-after-ms'],
    value.retryAfterMs,
    value.retry_after_ms,
    value['retry-after-ms'],
    ...headerSources.map((headers) => openCodeHeaderValue(headers, 'retry-after-ms')),
  ]
    .map(retryAfterMillisecondsValue)
    .filter((delay) => delay !== null);
  const normalizedRetryAfter = typeof retryAfter === 'string' ? retryAfter : null;
  const retryAfterDelays = [...retryAfterMsValues, retryAfterValueDelayMs(normalizedRetryAfter)].filter(
    (delay) => delay !== null
  );
  const message = String(metadata.message ?? value.message ?? (typeof value.error === 'string' ? value.error : ''));
  const normalizedTypes = errorTypes.map((type) => type.trim().toLowerCase());
  return {
    errorType: errorType ?? null,
    status,
    retryAfter: normalizedRetryAfter,
    retryAfterMs: retryAfterDelays.length > 0 ? Math.max(...retryAfterDelays) : null,
    accountQuota:
      metadata.accountQuota === true ||
      value.accountQuota === true ||
      normalizedTypes.some((type) => type === 'provider.free-limit' || /(?:^|[._])freeusagelimiterror$/.test(type)),
    modelAttributable:
      metadata.modelAttributable === true ||
      value.modelAttributable === true ||
      normalizedTypes.some((type) => /(?:^|[._-])model(?:[._-]|$)/i.test(type)),
    contentPolicyRejected:
      metadata.contentPolicyRejected === true ||
      value.contentPolicyRejected === true ||
      normalizedTypes.some((type) =>
        CONTENT_POLICY_ERROR_CODES.has(type.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''))
      ) ||
      CONTENT_POLICY_ERROR_PATTERNS.some((pattern) => pattern.test(message)),
  };
}

function openCodeCompletionFailureMetadata(events) {
  const errors = events.filter((event) => event?.type === 'error').map(openCodeErrorMetadata);
  const contentFilterTerminal = events.some(
    (event) =>
      event?.type === 'step_finish' &&
      String(event.part?.reason ?? '')
        .toLowerCase()
        .replaceAll('_', '-') === 'content-filter'
  );
  if (contentFilterTerminal) {
    errors.unshift({
      errorType: 'content_filter',
      status: null,
      retryAfter: null,
      accountQuota: false,
      modelAttributable: false,
      contentPolicyRejected: true,
    });
  }
  if (errors.length === 0) return {};

  // Preserve policy and source-wide stops first, then metadata needed to retry a model-attributable 429.
  const primary =
    errors.find((metadata) => metadata.contentPolicyRejected) ??
    errors.find((metadata) => metadata.accountQuota) ??
    errors.find((metadata) => metadata.modelAttributable && metadata.status === 429) ??
    errors.find((metadata) => metadata.modelAttributable && Number.isInteger(metadata.status)) ??
    errors[0];
  const modelRateLimits = errors.filter(
    (metadata) => metadata.modelAttributable && metadata.status === 429 && !metadata.accountQuota
  );
  const retryDelays = modelRateLimits.map(openCodeRetryDelayMs).filter((delay) => delay !== null);
  return {
    ...primary,
    ...(modelRateLimits.length > 0 && retryDelays.length > 0 ? { retryAfterMs: Math.max(...retryDelays) } : {}),
    accountQuota: errors.some((metadata) => metadata.accountQuota),
    contentPolicyRejected: errors.some((metadata) => metadata.contentPolicyRejected),
  };
}

function isPerKeyFailure(status) {
  return status === 401 || status === 402 || status === 429;
}

const CONTENT_POLICY_ERROR_CODES = new Set([
  'content_filter',
  'content_filter_blocked',
  'content_filter_violation',
  'content_policy_blocked',
  'content_policy_violation',
  'moderation_blocked',
  'moderation_rejected',
  'prompt_injection_detected',
  'refusal',
  'safety_filter',
  'safety_violation',
]);

const CONTENT_POLICY_ERROR_PATTERNS = [
  /flagged as potentially violating/i,
  /(?:content|safety) filter (?:was |has been )?(?:triggered|blocked|rejected|flagged)/i,
  /(?:content|safety|usage) policy (?:violation|blocked|rejected|flagged)/i,
  /prompt (?:injection )?patterns? detected/i,
  /prompt (?:was |is )?(?:flagged|rejected|blocked|not allowed)/i,
  /(?:request|content) (?:was |is )?(?:blocked|rejected) by (?:the )?(?:content|safety|moderation) (?:filter|policy)/i,
  /moderation (?:flagged|blocked|rejected|detected)/i,
  /content failed moderation/i,
  /violates? (?:our |the )?(?:content|safety|usage) policy/i,
];

function hasFilteredContent(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  return Object.values(result).some((category) => category?.filtered === true);
}

export function isContentPolicyError(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.contentPolicyRejected === true) return true;

  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  if (
    choices.some(
      (choice) =>
        String(choice?.finish_reason ?? '').toLowerCase() === 'content_filter' ||
        hasFilteredContent(choice?.content_filter_results)
    )
  ) {
    return true;
  }
  if (Array.isArray(payload.prompt_filter_results)) {
    if (payload.prompt_filter_results.some((result) => hasFilteredContent(result?.content_filter_results))) return true;
  }

  const errors = responseErrorObjects(payload);
  const codes = [
    ...errors.flatMap((error) => [error.code, error.type, error.metadata?.error_type]),
    payload.code,
    payload.type,
    payload.errorType,
  ];
  if (
    codes.some(
      (code) =>
        typeof code === 'string' && CONTENT_POLICY_ERROR_CODES.has(code.trim().toLowerCase().replaceAll('-', '_'))
    )
  ) {
    return true;
  }

  const messages = [...errors.map((error) => error.message), payload.message].filter(
    (message) => typeof message === 'string'
  );
  return CONTENT_POLICY_ERROR_PATTERNS.some((pattern) => messages.some((message) => pattern.test(message)));
}

function hasReportedNonZeroCost(usage) {
  if (usage === undefined || usage === null) return false;
  if (typeof usage !== 'object' || Array.isArray(usage)) return true;

  const inspect = (value, key = '', insideCostField = false) => {
    const inCostField = insideCostField || /cost/i.test(key);
    if (value === undefined) return false;
    if (value === null) return false;
    if (typeof value === 'number' || typeof value === 'string') {
      if (!inCostField) return false;
      if (typeof value === 'string' && value.trim() === '') return true;
      const amount = Number(value);
      return !Number.isFinite(amount) || amount !== 0;
    }
    if (typeof value === 'boolean') return inCostField;
    if (Array.isArray(value)) return inCostField || value.some((entry) => inspect(entry, '', false));
    if (typeof value !== 'object') return inCostField;
    return Object.entries(value).some(([childKey, child]) => inspect(child, childKey, inCostField));
  };

  return inspect(usage);
}

async function quarantineReportedCost(source, model, quarantineFile) {
  if (isOperatorOnlyQuarantine(source, model)) return;
  await withQuarantineWriteLock(quarantineFile, async (saveState) => {
    const state = await loadQuarantineStateLocked(quarantineFile);
    upsertQuarantine(state, {
      source,
      model,
      reason: 'non_zero_cost',
      hours: MAX_QUARANTINE_HOURS,
    });
    await saveState(state);
  });
}

export async function readBoundedPrompt(path) {
  const handle = await open(path, 'r');
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error('Prompt must be a regular file');
    if (metadata.size > MAX_PROMPT_FILE_BYTES)
      throw new Error(`Prompt file must be at most ${MAX_PROMPT_FILE_BYTES} bytes`);
    const buffer = Buffer.alloc(MAX_PROMPT_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_PROMPT_FILE_BYTES) throw new Error(`Prompt file must be at most ${MAX_PROMPT_FILE_BYTES} bytes`);
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

const OPENCODE_TOOL_DENY_CONFIG = JSON.stringify({
  // V1 keys remain accepted for users on the current CLI and cover all built-ins.
  tools: {
    read: false,
    edit: false,
    bash: false,
    task: false,
    glob: false,
    grep: false,
    write: false,
    patch: false,
    webfetch: false,
    websearch: false,
    question: false,
    skill: false,
    lsp: false,
  },
  permission: {
    read: 'deny',
    edit: 'deny',
    bash: 'deny',
    task: 'deny',
    glob: 'deny',
    grep: 'deny',
    write: 'deny',
    patch: 'deny',
    webfetch: 'deny',
    websearch: 'deny',
    question: 'deny',
    skill: 'deny',
    lsp: 'deny',
  },
  // Keep tool invocation and separately configured extension sources disabled.
  // V2 policies are hard denies and take precedence over saved approvals.
  policies: [
    { action: 'provider.use', resource: '*', effect: 'deny' },
    { action: 'provider.use', resource: 'opencode', effect: 'allow' },
    { action: 'integration.connect', resource: '*', effect: 'deny' },
    { action: 'integration.use', resource: '*', effect: 'deny' },
    { action: 'integration.use', resource: 'opencode', effect: 'allow' },
    { action: 'tool.use', resource: '*', effect: 'deny' },
    { action: 'mcp.use', resource: '*', effect: 'deny' },
    { action: 'skill.use', resource: '*', effect: 'deny' },
    { action: 'plugin.use', resource: '*', effect: 'deny' },
    { action: 'websearch.use', resource: '*', effect: 'deny' },
  ],
});

export async function runOpenCodeCompletion({
  command = 'opencode',
  model,
  prompt,
  maxTokens,
  timeoutMs,
  providerOwned = false,
  environment = process.env,
  spawnImpl = spawn,
  platform = process.platform,
  terminateWindowsProcessTreeImpl = terminateWindowsProcessTree,
}) {
  if (isDisabledFreeModel(model)) {
    return { error: 'Model ID is not approved by free-model policy' };
  }
  const exactSolarMini = model === SOLAR_MINI_4_5_MODEL;
  if (
    typeof model !== 'string' ||
    (!/^[A-Za-z0-9._/-]+-free$/.test(model) && !(exactSolarMini && providerOwned === true))
  ) {
    return { error: 'OpenCode model is not an eligible free catalog ID' };
  }
  if (
    maxTokens !== undefined &&
    (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_COMPLETION_TOKENS)
  ) {
    return { error: 'Invalid token limit' };
  }
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_OPENCODE_TIMEOUT_MS)
  ) {
    return { error: 'Invalid OpenCode timeout' };
  }
  const profile = freeModelProfile(model, maxTokens, 'opencode');
  const effectiveTimeoutMs = timeoutMs ?? profile.timeoutMs;
  if (!Number.isSafeInteger(profile.maxTokens) || profile.maxTokens < 1 || profile.maxTokens > MAX_COMPLETION_TOKENS) {
    return { error: 'Invalid token limit' };
  }
  if (
    !Number.isSafeInteger(effectiveTimeoutMs) ||
    effectiveTimeoutMs < 1 ||
    effectiveTimeoutMs > MAX_OPENCODE_TIMEOUT_MS
  ) {
    return { error: 'Invalid OpenCode timeout' };
  }
  const callerCwd = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'free-model-opencode-'));
  const promptPath = join(directory, 'request.txt');
  let finishCleanup;
  const cleanupFinished = new Promise((resolveCleanup) => {
    finishCleanup = resolveCleanup;
  });
  let unregisterSignalCleanup = () => {};
  try {
    await writeFile(promptPath, prompt, { encoding: 'utf8', mode: 0o600 });
    const env = {
      ...opencodeRuntimeEnvironment(environment, directory, platform, callerCwd),
      OPENCODE_CONFIG_CONTENT: OPENCODE_TOOL_DENY_CONFIG,
      OPENCODE_PURE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      OPENCODE_DISABLE_PRUNE: '1',
    };
    const resolvedCommand = resolveOpenCodeCommand(command, {
      environment,
      cwd: callerCwd,
      projectRoot: FREE_MODEL_PROJECT_ROOT,
      platform,
    });
    if (!resolvedCommand) {
      const error = new Error(`OpenCode CLI was not found outside the project paths: ${command}`);
      error.code = 'ENOENT';
      throw error;
    }
    const events = await new Promise((resolve, reject) => {
      const args = [
        '--standalone',
        'run',
        '--format',
        'json',
        '--model',
        `opencode/${model}`,
        ...(profile.reasoningEffort ? ['--variant', profile.reasoningEffort] : []),
        '--file',
        promptPath,
        `Answer the attached request concisely (about ${profile.maxTokens} tokens or fewer). Do not use tools.`,
      ];
      const commandShim = resolveCommandShim(resolvedCommand, args, { env, cwd: directory });
      const child = spawnImpl(commandShim.command, commandShim.args, {
        cwd: directory,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: platform !== 'win32',
        windowsHide: true,
        ...commandShim.spawnOptions,
      });
      const chunks = [];
      let outputBytes = 0;
      let stopping = false;
      let timedOut = false;
      let outputExceeded = false;
      let terminationError = null;
      let terminationKillError = null;
      let killTimer;
      let terminationCloseTimer;
      let timer;
      let settled = false;
      let childClosed = false;
      let killPromise = Promise.resolve();
      const settle = (finish, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        clearTimeout(terminationCloseTimer);
        finish(value);
      };
      const parseCapturedOutput = () => {
        const parsed = [];
        let malformedJsonl = false;
        for (const line of Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter(Boolean)) {
          try {
            const event = JSON.parse(line);
            if (event && typeof event === 'object' && !Array.isArray(event)) parsed.push(event);
            else malformedJsonl = true;
          } catch {
            malformedJsonl = true;
          }
        }
        return { parsed, malformedJsonl };
      };
      const processFailureError = (message, parsed, code) => {
        const metadata = openCodeCompletionFailureMetadata(parsed);
        const reportedCosts = openCodeReportedCosts(parsed);
        if ((message || code !== 0) && reportedCosts.some((cost) => !isExactZeroCost(cost))) {
          const error = new Error('OpenCode reported non-zero or invalid cost');
          error.safetyStop = true;
          error.reportedCost = true;
          Object.assign(error, metadata);
          if (message) error.processFailure = message;
          return error;
        }
        if (message) {
          const error = new Error(message);
          Object.assign(error, metadata);
          return error;
        }
        const type =
          typeof metadata.errorType === 'string' && /^[a-z0-9._-]+$/i.test(metadata.errorType)
            ? metadata.errorType
            : '';
        const status = metadata.status;
        const statusText = Number.isInteger(status) && status >= 100 && status <= 599 ? ` (HTTP ${status})` : '';
        const error = new Error(`OpenCode exited ${code ?? 'null'}${type ? `: ${type}${statusText}` : ''}`);
        Object.assign(error, metadata);
        return error;
      };
      const processTerminationFailureError = (parsed) => {
        const reasons = [terminationError?.message ?? String(terminationError)];
        if (terminationKillError) {
          reasons.push(`direct child kill: ${terminationKillError.message ?? String(terminationKillError)}`);
        }
        const error = processFailureError(`OpenCode process termination failed: ${reasons.join('; ')}`, parsed, null);
        error.safetyStop = true;
        return error;
      };
      const armTerminationCloseDeadline = () => {
        if (childClosed) return;
        terminationCloseTimer = setTimeout(() => {
          terminationError ??= new Error('OpenCode did not close after termination');
          const { parsed } = parseCapturedOutput();
          child.stdout.destroy?.();
          child.stderr.destroy?.();
          child.unref?.();
          settle(reject, processTerminationFailureError(parsed));
        }, 5_000);
      };
      const stopChild = () => {
        if (stopping) return killPromise;
        stopping = true;
        clearTimeout(timer);
        if (platform === 'win32') {
          killPromise = Promise.resolve()
            .then(() => terminateWindowsProcessTreeImpl(child.pid))
            .catch((error) => {
              terminationError = error;
              try {
                child.kill('SIGKILL');
              } catch (killError) {
                terminationKillError = killError;
              }
            })
            .finally(armTerminationCloseDeadline);
          return killPromise;
        }
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch (error) {
          if (error?.code !== 'ESRCH') terminationError = error;
        }
        killPromise = new Promise((resolveKill) => {
          killTimer = setTimeout(() => {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch (error) {
              if (error?.code !== 'ESRCH') terminationError = error;
            }
            armTerminationCloseDeadline();
            resolveKill();
          }, 2_000);
        });
        return killPromise;
      };
      unregisterSignalCleanup = registerOpenCodeSignalCleanup(() => {
        if (!childClosed && child.pid) void stopChild();
        return cleanupFinished;
      });
      timer = setTimeout(() => {
        timedOut = true;
        void stopChild();
      }, effectiveTimeoutMs);
      child.stdout.on('data', (chunk) => {
        const capturedBytes = Math.max(0, MAX_OPENCODE_OUTPUT_BYTES - outputBytes);
        if (capturedBytes > 0) {
          chunks.push(capturedBytes >= chunk.byteLength ? chunk : Buffer.from(chunk.subarray(0, capturedBytes)));
        }
        outputBytes += chunk.byteLength;
        if (outputBytes > MAX_OPENCODE_OUTPUT_BYTES && !outputExceeded) {
          outputExceeded = true;
          void stopChild();
        }
      });
      child.stderr.on('data', () => {});
      child.once('error', (error) => {
        if (stopping && terminationError) {
          terminationKillError = error;
          return;
        }
        settle(reject, error);
      });
      child.once('close', (code, signal) => {
        childClosed = true;
        clearTimeout(timer);
        clearTimeout(terminationCloseTimer);
        void (async () => {
          if (stopping) await killPromise;
          if (settled) return;
          clearTimeout(killTimer);
          clearTimeout(terminationCloseTimer);
          const { parsed, malformedJsonl } = parseCapturedOutput();
          const processFailure = terminationError
            ? `OpenCode process termination failed: ${terminationError.message}`
            : timedOut
              ? `OpenCode timed out after ${effectiveTimeoutMs}ms`
              : outputExceeded
                ? `OpenCode output exceeded ${MAX_OPENCODE_OUTPUT_BYTES} bytes`
                : malformedJsonl
                  ? 'OpenCode returned malformed JSONL output'
                  : null;
          if (terminationError) throw processTerminationFailureError(parsed);
          if (processFailure || code !== 0) throw processFailureError(processFailure, parsed, code ?? signal);
          return parsed;
        })().then(
          (value) => settle(resolve, value),
          (error) => settle(reject, error)
        );
      });
    });
    const reportedCosts = openCodeReportedCosts(events);
    if (reportedCosts.some((cost) => !isExactZeroCost(cost))) {
      return { error: 'OpenCode reported non-zero or invalid cost', safetyStop: true };
    }
    const errorMetadata = openCodeCompletionFailureMetadata(events);
    if (Object.keys(errorMetadata).length > 0) {
      return {
        error: 'OpenCode reported a provider completion error',
        ...errorMetadata,
      };
    }
    if (
      events.some(
        (event) =>
          event.type === 'tool_use' ||
          (event.type === 'done' && Array.isArray(event.rejected) && event.rejected.length > 0)
      )
    ) {
      return { error: 'OpenCode reported an error or attempted a tool call' };
    }
    const finishedSteps = events.filter((event) => event.type === 'step_finish');
    const finalStep = finishedSteps.at(-1);
    const finalStepReason =
      typeof finalStep?.part?.reason === 'string' ? finalStep.part.reason.trim().toLowerCase() : null;
    const explicitTerminal = events.some((event) => event.type === 'done') || finalStepReason === 'stop';
    const content = events
      .filter((event) => event.type === 'text' && typeof event.part?.text === 'string')
      .map((event) => event.part.text)
      .join('');
    const tokens = finalStep?.part?.tokens;
    const usage = tokens
      ? {
          input_tokens: tokens.input,
          output_tokens: tokens.output,
          reasoning_tokens: tokens.reasoning,
          ...(reportedCosts.length > 0 ? { cost: reportedCosts.reduce((total, cost) => total + Number(cost), 0) } : {}),
        }
      : null;
    if (finalStepReason === 'length') return { model, content, finishReason: 'length', usage };
    // OpenCode V2 can exit cleanly after final text without emitting its final step_finish event.
    const cleanFreeTextExit =
      model.endsWith('-free') &&
      finishedSteps.length === 0 &&
      events.some((event) => event.type === 'text' && event.part?.text?.trim());
    const terminal = explicitTerminal || cleanFreeTextExit;
    if (!terminal || !content.trim() || (finalStepReason !== null && finalStepReason !== 'stop')) {
      return { error: 'OpenCode did not return a complete non-empty response' };
    }
    return {
      model,
      content,
      finishReason: 'stop',
      usage,
    };
  } finally {
    try {
      await rm(directory, { recursive: true, force: true });
    } finally {
      unregisterSignalCleanup();
      finishCleanup();
    }
  }
}

const ROUTE_DOWN_STATUSES = new Set([502, 503]);
const ROUTE_DOWN_ERROR_TYPES = ['provider_overloaded', 'provider_unavailable'];
const TIMEOUT_STATUSES = new Set([408, 504]);

/**
 * True when the provider says it cannot serve the model. A length cutoff, an empty or unfinished answer, a timeout
 * and a failure with no status or provider attribution say nothing about the route being down.
 */
function isRouteOutage({ status, modelAttributable = false, errorTypes = [] }) {
  if (TIMEOUT_STATUSES.has(status) || errorTypes.includes('timeout')) return false;
  if (ROUTE_DOWN_STATUSES.has(status) || errorTypes.some((type) => ROUTE_DOWN_ERROR_TYPES.includes(type))) return true;
  // A 404 can also come from an account setting, so like a 429 or 5xx it counts only when attributed.
  return (
    modelAttributable &&
    (status === 404 || status === 429 || status >= 500 || errorTypes.includes('rate_limit_exceeded'))
  );
}

/** What an OpenRouter failure says about the route. After HTTP 200 is committed, the status is in the body. */
function openRouterRouteFailure(response, payload) {
  const bodyStatus =
    response.status === 200
      ? responseErrorObjects(payload)
          .map((error) => Number(error.code))
          .find((code) => code >= 400 && code <= 599)
      : undefined;
  const status = bodyStatus ?? response.status;
  return {
    status,
    modelAttributable:
      isModelAttributableOpenRouterFailure(response, payload) ||
      ((bodyStatus !== undefined || status === 404) && hasUpstreamProviderMetadata(payload)),
    errorTypes: normalizedOpenRouterErrorTypes(payload),
  };
}

/** OpenCode gives one `errorType`, dotted or not: `provider.overloaded`, `provider_overloaded`, `timeout`. */
function openCodeRouteFailure({ status, modelAttributable, errorType }) {
  const type = String(errorType ?? '')
    .trim()
    .toLowerCase()
    .replace(/[.-]/g, '_');
  const name = /^(?:(?:provider|model)_)?(overloaded|unavailable|timeout)$/.exec(type)?.[1];
  const errorTypes = name ? [name === 'timeout' ? name : `provider_${name}`] : [];
  return { status, modelAttributable, errorTypes };
}

/**
 * Nemotron is preferred but often overloaded: a route that was out in this run is quarantined for
 * NEMOTRON_COOLDOWN_HOURS so later runs skip it, then it is tried again once the hold expires. `errors` holds
 * `source/model: reason` lines for outages only. An operator-managed or already-held route is left alone.
 */
export async function quarantineFailedNemotronRoutes(
  errors,
  quarantineFile = DEFAULT_QUARANTINE_FILE,
  now = Date.now()
) {
  const routes = new Map();
  for (const line of errors) {
    const match = /^(kilo|openrouter|groq|opencode)\/(\S+?):\s/.exec(line);
    if (match && isNemotronModel(match[2]) && !isOperatorOnlyQuarantine(match[1], match[2])) {
      routes.set(`${match[1]}/${match[2]}`, { source: match[1], model: match[2] });
    }
  }
  if (routes.size === 0) return [];
  await withQuarantineWriteLock(quarantineFile, async (saveState) => {
    const state = await loadQuarantineStateLocked(quarantineFile, now);
    for (const route of routes.values()) {
      upsertQuarantine(state, { ...route, reason: 'provider_outage', hours: NEMOTRON_COOLDOWN_HOURS, now });
    }
    await saveState(state);
  });
  return [...routes.keys()];
}

export async function completeWithFreeModel(prompt, options = {}) {
  const outages = new Set();
  try {
    const result = await completeWithFreeModelRun(prompt, options, outages);
    outages.delete(`${result.source}/${result.model}`); // It answered on a retry, so it is not out.
    return result;
  } finally {
    if (options.model === undefined) {
      try {
        await quarantineFailedNemotronRoutes(
          [...outages].map((route) => `${route}: outage`),
          options.quarantineFile ?? DEFAULT_QUARANTINE_FILE
        );
      } catch {
        // Recording the cooldown must never mask the completion or its error.
      }
    }
  }
}

async function completeWithFreeModelRun(prompt, options, outages) {
  const errors = [];
  const noteOutage = (candidate, failure) => {
    if (isRouteOutage(failure ?? {})) outages.add(`${candidate.source}/${candidate.model}`);
  };
  const {
    fetchImpl = fetch,
    provider,
    model,
    openRouterKey = process.env.OPENROUTER_API_KEY,
    readWindowsUserOpenRouterKey = readWindowsUserOpenRouterKeyFromHost,
    groqApiKey = process.env.GROQ_API_KEY,
    groqApiKeys = process.env.GROQ_API_KEYS
      ? process.env.GROQ_API_KEYS.split(',')
          .map((k) => k.trim())
          .filter(Boolean)
      : [],
    groqFreePlan = process.env.GROQ_FREE_PLAN === '1',
    kiloCommand,
    runKilo = runKiloCompletion,
    opencodeCommand = process.env.OPENCODE_CLI ?? 'opencode',
    runOpenCode = runOpenCodeCompletion,
    maxTokens,
    waitForKiloBackoff = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    waitForRetryAfter = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    quarantineFile = DEFAULT_QUARANTINE_FILE,
    poolStateFile: requestedPoolStateFile,
    initializeLegacyQuarantine = true,
    onCatalogError = () => {},
    onOpenRouterQuota = () => {},
    onAllFreeExhausted = () => {},
    stderr = { write: () => {} },
  } = options;
  if (provider !== undefined && !PROVIDER_SOURCES.has(provider)) {
    throw new Error('Unsupported provider: ' + provider);
  }
  if (model !== undefined && (typeof model !== 'string' || !MODEL_ID_PATTERN.test(model))) {
    throw new Error('Invalid model ID');
  }
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`Prompt must contain 1 to ${MAX_PROMPT_CHARS} characters`);
  }
  if (
    maxTokens !== undefined &&
    (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_COMPLETION_TOKENS)
  ) {
    throw new Error(`maxTokens must be an integer from 1 to ${MAX_COMPLETION_TOKENS}`);
  }
  const effectiveKiloCommand = kiloCommand === '' ? '' : (kiloCommand ?? (await resolveKiloCli()));
  const groqKeys = normalizeGroqKeys(groqApiKey, groqApiKeys);
  const orderedCandidates = orderFreeModelRoutes(
    await loadCatalogs({
      fetchImpl,
      provider,
      openRouterKey,
      groqApiKey: groqFreePlan ? groqKeys[0] : '',
      groqApiKeys: groqFreePlan ? groqKeys : [],
      quarantineFile,
      initializeLegacyQuarantine,
      onCatalogError,
    })
  );
  const available = orderedCandidates.filter((candidate) => model === undefined || candidate.model === model);
  if ((provider !== undefined || model !== undefined) && available.length === 0) {
    const route = [provider, model].filter(Boolean).join('/');
    throw new Error('No verified free model route matches ' + (route || 'the requested selection'));
  }
  const poolStateFile =
    requestedPoolStateFile ??
    (quarantineFile === DEFAULT_QUARANTINE_FILE ? DEFAULT_POOL_STATE_FILE : `${quarantineFile}.pool-state.json`);
  const exhausted = new Set();
  const exhaustedGroqKeys = new Set();
  const attempts = new Map();
  let activeOpenRouterKey = openRouterKey ?? '';
  let openRouterCredentialRefreshAttempted = false;
  const refreshOpenRouterCredential = async () => {
    if (openRouterCredentialRefreshAttempted) return false;
    openRouterCredentialRefreshAttempted = true;
    let candidateKey;
    try {
      candidateKey = await readWindowsUserOpenRouterKey();
    } catch {
      return false;
    }
    if (typeof candidateKey !== 'string') return false;
    const refreshedKey = candidateKey.trim();
    if (!refreshedKey || refreshedKey === activeOpenRouterKey) return false;
    activeOpenRouterKey = refreshedKey;
    return true;
  };
  const probeOpenRouterQuotaWithCredentialRefresh = async ({ bootstrap = false } = {}) => {
    const originalKey = activeOpenRouterKey;
    if (bootstrap && !activeOpenRouterKey) await refreshOpenRouterCredential();
    let quota = await probeOpenRouterQuota({ fetchImpl, openRouterKey: activeOpenRouterKey });
    if (quota.reason === 'http_401' && (await refreshOpenRouterCredential())) {
      quota = await probeOpenRouterQuota({ fetchImpl, openRouterKey: activeOpenRouterKey });
    }
    return { quota, keyChanged: activeOpenRouterKey !== originalKey };
  };

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  const requestCounts = () => {
    const counts = {
      kilo: attempts.get('kilo') ?? 0,
      openrouter: attempts.get('openrouter') ?? 0,
    };
    for (const source of ['opencode', 'groq']) {
      if (attempts.has(source)) counts[source] = attempts.get(source);
    }
    return counts;
  };
  let allFreeExhausted = false;
  try {
    if (available.some((entry) => entry.source === 'kilo') && !effectiveKiloCommand) {
      exhausted.add('kilo');
      errors.push('kilo: Kilo CLI not found; install the Kilo Code extension or set KILO_CLI');
    }
    const kiloCooldownUntil = await getKiloCooldownUntil({ stateFile: poolStateFile });
    if (kiloCooldownUntil !== null && available.some((entry) => entry.source === 'kilo')) {
      exhausted.add('kilo');
      stderr.write(
        `Kilo is cooling down after HTTP 429 until ${new Date(kiloCooldownUntil).toISOString()}; skipping this run.\n`
      );
    }
    const stopForReportedCost = async (candidate, detail = 'provider reported non-zero or invalid completion cost') => {
      const quarantineNote = isOperatorOnlyQuarantine(candidate.source, candidate.model)
        ? '; quarantine is operator-managed'
        : '';
      const message = `${candidate.source}/${candidate.model}: ${detail}${quarantineNote}; refusing further requests. Requests attempted: ${JSON.stringify(requestCounts())}`;
      try {
        await quarantineReportedCost(candidate.source, candidate.model, quarantineFile);
      } catch (error) {
        const failure = new Error(`${message} Persistent quarantine failed: ${error.message}`, { cause: error });
        failure.safetyStop = true;
        failure.costSafetyStopHandled = true;
        throw failure;
      }
      const error = new Error(message);
      error.safetyStop = true;
      error.costSafetyStopHandled = true;
      throw error;
    };
    const stopForContentPolicy = (candidate) => {
      const error = new Error(
        `${candidate.source}/${candidate.model}: provider content policy rejected or filtered this request. Requests attempted: ${JSON.stringify(requestCounts())}`
      );
      error.contentPolicyRejected = true;
      throw error;
    };
    const recordModelFailureSafely = async (options) => {
      try {
        return await recordModelFailure({ ...options, stateFile: poolStateFile, quarantineFile });
      } catch (error) {
        const failure = new Error(`Could not persist ${options.source} model failure state: ${error.message}`, {
          cause: error,
        });
        failure.safetyStop = true;
        throw failure;
      }
    };
    const recordAttributableFailure = async (candidate, failure, { include429 = false } = {}) => {
      if (
        failure?.modelAttributable !== true ||
        !Number.isInteger(failure.status) ||
        failure.status === 401 ||
        failure.status === 402 ||
        (failure.status === 429 && !include429) ||
        failure.accountQuota === true
      ) {
        return null;
      }
      const recorded = await recordModelFailureSafely({ source: candidate.source, model: candidate.model });
      if (recorded.quarantineHours !== null) {
        stderr.write(
          `${candidate.source} model ${candidate.model} was quarantined for ${recorded.quarantineHours} hours after attributable failures.\n`
        );
      }
      return recorded;
    };
    const persistKiloRateLimit = async () => {
      try {
        await markKiloRateLimited({ stateFile: poolStateFile, quarantineFile });
        exhausted.add('kilo');
      } catch (error) {
        const failure = new Error(`Could not persist Kilo HTTP 429 cooldown: ${error.message}`, { cause: error });
        failure.safetyStop = true;
        throw failure;
      }
    };
    let openRouterQuotaChecked = false;
    let openRouterQuotaKnownPositive = false;
    let openRouterQuotaInitiallyUnknown = false;
    let openRouterRetryCount = 0;
    const ensureOpenRouterAvailable = async () => {
      if (exhausted.has('openrouter')) return false;
      if (!openRouterQuotaChecked) {
        openRouterQuotaChecked = true;
        if (await isOpenRouterQuotaExhaustedToday({ stateFile: poolStateFile })) {
          exhausted.add('openrouter');
          stderr.write('OpenRouter daily free-model quota was exhausted earlier today; skipping this run.\n');
          return false;
        }
        const quotaProbeStartedAt = Date.now();
        const { quota } = await probeOpenRouterQuotaWithCredentialRefresh({ bootstrap: true });
        if (quota.reason === 'ok') {
          onOpenRouterQuota(quota);
          if (quota.remaining <= 0 || quota.used >= quota.limit) {
            await markOpenRouterQuotaExhausted({ stateFile: poolStateFile, quarantineFile, now: quotaProbeStartedAt });
            exhausted.add('openrouter');
            stderr.write('OpenRouter daily free-model quota is exhausted; skipping this run.\n');
            return false;
          }
          openRouterQuotaKnownPositive = true;
        } else if (quota.reason === 'http_401' || quota.reason === 'http_402') {
          exhausted.add('openrouter');
          stderr.write(`OpenRouter quota endpoint returned ${quota.reason}; skipping OpenRouter for this run.\n`);
          return false;
        } else {
          openRouterQuotaInitiallyUnknown = true;
          stderr.write(
            `OpenRouter quota unknown (${quota.reason}${quota.detail ? `: ${quota.detail}` : ''}); allowing at most one inference attempt.\n`
          );
        }
      }
      return !exhausted.has('openrouter');
    };
    let openRouterQuotaCheckedAfterAttempt = 0;
    const refreshOpenRouterQuotaAfterAttempt = async () => {
      const openRouterAttempts = attempts.get('openrouter') ?? 0;
      if (openRouterAttempts <= openRouterQuotaCheckedAfterAttempt) {
        return openRouterQuotaKnownPositive && !exhausted.has('openrouter');
      }
      openRouterQuotaCheckedAfterAttempt = openRouterAttempts;
      openRouterQuotaKnownPositive = false;
      const quotaProbeStartedAt = Date.now();
      const { quota, keyChanged } = await probeOpenRouterQuotaWithCredentialRefresh();
      if (quota.reason === 'ok') {
        onOpenRouterQuota(quota);
        if (quota.remaining <= 0 || quota.used >= quota.limit) {
          await markOpenRouterQuotaExhausted({ stateFile: poolStateFile, quarantineFile, now: quotaProbeStartedAt });
          exhausted.add('openrouter');
          stderr.write('OpenRouter daily free-model quota is exhausted; skipping remaining OpenRouter routes.\n');
        } else {
          openRouterQuotaKnownPositive = true;
          if (keyChanged) openRouterQuotaInitiallyUnknown = false;
        }
      } else if (quota.reason === 'http_401' || quota.reason === 'http_402') {
        exhausted.add('openrouter');
        stderr.write(
          `OpenRouter quota endpoint returned ${quota.reason} after an attempt; skipping remaining routes.\n`
        );
      } else {
        const detail = quota.detail ? `: ${sanitizeErrorMessage(quota.detail)}` : '';
        stderr.write(`OpenRouter quota refresh unknown (${quota.reason}${detail}); skipping remaining routes.\n`);
      }
      if (openRouterQuotaInitiallyUnknown || !openRouterQuotaKnownPositive) exhausted.add('openrouter');
      return openRouterQuotaKnownPositive && !exhausted.has('openrouter');
    };
    const refreshOpenRouterQuotaAfterUnauthorized = async (candidate) => {
      if (candidate.authRetryAttempt === true || !(await refreshOpenRouterCredential())) return false;
      openRouterQuotaKnownPositive = false;
      const quotaProbeStartedAt = Date.now();
      const quota = await probeOpenRouterQuota({ fetchImpl, openRouterKey: activeOpenRouterKey });
      if (quota.reason === 'ok') {
        onOpenRouterQuota(quota);
        if (quota.remaining <= 0 || quota.used >= quota.limit) {
          await markOpenRouterQuotaExhausted({ stateFile: poolStateFile, quarantineFile, now: quotaProbeStartedAt });
          exhausted.add('openrouter');
          stderr.write(
            'OpenRouter daily free-model quota is exhausted after refreshing credentials; skipping this run.\n'
          );
          return false;
        }
        openRouterQuotaKnownPositive = true;
        openRouterQuotaInitiallyUnknown = false;
        return true;
      }
      exhausted.add('openrouter');
      if (quota.reason === 'http_401' || quota.reason === 'http_402') {
        stderr.write(
          `OpenRouter quota endpoint returned ${quota.reason} with the refreshed credential; skipping this run.\n`
        );
      } else {
        const detail = quota.detail ? `: ${sanitizeErrorMessage(quota.detail)}` : '';
        stderr.write(
          `OpenRouter quota unknown after credential refresh (${quota.reason}${detail}); skipping this run.\n`
        );
      }
      return false;
    };
    const handleOpenRouterFailure = async ({
      candidate,
      response,
      payload,
      quotaWasPositive,
      retryAttempt,
      requestStartedAt,
    }) => {
      const status = response?.status;
      const transientServerFailure = Number.isInteger(status) && status >= 500 && status <= 599;
      const transientTypedFailure = status === 200 && hasTransientOpenRouterProviderError(payload);
      const dailyQuotaFailure = isOpenRouterDailyQuotaError(payload);
      const limitSources = openRouterLimitSources(payload);
      if (limitSources.includes('openrouter_free_tier_daily')) {
        await markOpenRouterQuotaExhausted({ stateFile: poolStateFile, quarantineFile, now: requestStartedAt });
      }
      if (status === 401) {
        if (await refreshOpenRouterQuotaAfterUnauthorized(candidate)) {
          return { retry: true, delayMs: 0, authRefresh: true };
        }
        exhausted.add('openrouter');
        return { retry: false };
      }
      if (status === 402) {
        exhausted.add('openrouter');
        return { retry: false };
      }
      const isPlatformLimit =
        limitSources.some((source) => source.startsWith('openrouter_')) || openRouterPlatformRemaining(response) === 0;
      const rateLimitFailure =
        status === 429 || hasOpenRouterRateLimitError(payload) || dailyQuotaFailure || isPlatformLimit;
      // Noted before the quota probe below, which can end this handler on its own.
      if (!isPlatformLimit && !dailyQuotaFailure) noteOutage(candidate, openRouterRouteFailure(response, payload));
      let quotaRefreshed = false;
      let refreshedQuotaRemains = openRouterQuotaKnownPositive;
      if (rateLimitFailure) {
        refreshedQuotaRemains = await refreshOpenRouterQuotaAfterAttempt();
        quotaRefreshed = true;
        if (!refreshedQuotaRemains) return { retry: false };
      }
      if (isPlatformLimit || dailyQuotaFailure) {
        exhausted.add('openrouter');
        stderr.write(
          'OpenRouter platform rate limit or daily quota applies to this run; skipping its remaining routes.\n'
        );
        return { retry: false };
      }
      const attributed = isModelAttributableOpenRouterFailure(response, payload);
      let failureResult = null;
      if (attributed) {
        try {
          failureResult = await recordModelFailureSafely({
            source: 'openrouter',
            model: candidate.model,
            rateLimit: status === 429 || hasOpenRouterRateLimitError(payload),
          });
        } catch (error) {
          throw error;
        }
        if (failureResult.quarantineHours !== null) {
          stderr.write(
            `OpenRouter model ${candidate.model} was quarantined for ${failureResult.quarantineHours} hours after attributable failures.\n`
          );
        }
      }
      const retryAfterMs = retryAfterDelayMs(response);
      if (retryAfterMs !== null && retryAfterMs > MAX_OPENROUTER_RETRY_AFTER_MS) {
        if (status === 429 && attributed) {
          if (refreshedQuotaRemains) {
            stderr.write(
              `OpenRouter model ${candidate.model} Retry-After exceeds ${MAX_OPENROUTER_RETRY_AFTER_MS / 1000}s; skipping this model and checking the next route.\n`
            );
          }
          // A zero or unknown refresh already marks OpenRouter exhausted, so the loop cannot rotate.
          return { retry: false };
        }
        exhausted.add('openrouter');
        stderr.write(
          `OpenRouter Retry-After exceeds ${MAX_OPENROUTER_RETRY_AFTER_MS / 1000}s; skipping its remaining routes for this run.\n`
        );
        return { retry: false };
      }
      const clientError = Number.isInteger(status) && status >= 300 && status < 500;
      if (
        !quotaRefreshed &&
        (status === 429 || transientTypedFailure || transientServerFailure || response?.ok === true || clientError)
      ) {
        await refreshOpenRouterQuotaAfterAttempt();
      }
      if (openRouterQuotaInitiallyUnknown) exhausted.add('openrouter');
      if (!openRouterQuotaKnownPositive) exhausted.add('openrouter');
      if (retryAttempt) {
        // This route's retry is spent; only a fresh positive quota permits the next model below.
        return { retry: false };
      }
      if (
        !quotaWasPositive ||
        !openRouterQuotaKnownPositive ||
        (attempts.get('openrouter') ?? 0) >= MAX_ATTEMPTS_PER_SOURCE ||
        openRouterRetryCount >= MAX_OPENROUTER_RETRIES ||
        (!attributed && !transientServerFailure && !transientTypedFailure)
      ) {
        return { retry: false };
      }
      if (failureResult?.quarantineHours !== null && failureResult?.quarantineHours !== undefined) {
        return { retry: false };
      }
      return {
        retry: true,
        delayMs: retryAfterMs ?? (status === 429 || hasOpenRouterRateLimitError(payload) ? 1000 : 0),
      };
    };
    for (let candidateIndex = 0; candidateIndex < available.length; candidateIndex += 1) {
      const candidate = available[candidateIndex];
      if (exhausted.has(candidate.source)) continue;
      if (candidate.source === 'openrouter' && !(await ensureOpenRouterAvailable())) continue;
      const sourceAttempts = attempts.get(candidate.source) ?? 0;
      if (sourceAttempts >= MAX_ATTEMPTS_PER_SOURCE) continue;
      if (candidate.source === 'openrouter' && !activeOpenRouterKey) continue;
      if (candidate.source === 'groq' && (!groqKeys.length || !groqFreePlan)) continue;
      if (candidate.source === 'opencode' && !opencodeCommand) continue;
      attempts.set(candidate.source, sourceAttempts + 1);
      const routeProfile = freeModelProfile(candidate.model, maxTokens, candidate.source);
      const routeMaxTokens = routeProfile.maxTokens;
      const routeTimeoutMs = routeProfile.timeoutMs;
      if (candidate.source === 'kilo') {
        try {
          const effectiveMaxTokens = candidate.maxTokensOverride ?? routeMaxTokens;
          const result = await runKilo({
            command: effectiveKiloCommand,
            source: 'kilo',
            model: candidate.model,
            prompt,
            maxTokens: effectiveMaxTokens,
            timeoutMs: routeTimeoutMs,
          });
          if (result?.reportedCost === true || hasReportedNonZeroCost(result?.usage)) {
            await stopForReportedCost(candidate);
          }
          if (result?.safetyStop) {
            const error = new Error(result.error ?? 'Kilo completion safety stop');
            error.safetyStop = true;
            throw error;
          }
          if (isContentPolicyError(result)) stopForContentPolicy(candidate);
          if (result?.status === 401 || result?.status === 402) {
            exhausted.add(candidate.source);
            errors.push(`kilo/${candidate.model}: ${result.error ?? `HTTP ${result.status}`}`);
            continue;
          }
          if (result?.status === 429) {
            await persistKiloRateLimit();
            errors.push(`kilo/${candidate.model}: ${result.error ?? 'HTTP 429'}`);
            continue;
          }
          if (result?.finishReason === 'length') {
            const isSolarMini = candidate.model === SOLAR_MINI_4_5_MODEL;
            const alreadyRetried = candidate.solarMiniTokenRetry === true;
            const increasedTokens = increasedSolarMiniMaxTokens(routeMaxTokens);
            if (isSolarMini && !alreadyRetried && increasedTokens !== null) {
              stderr.write(
                `Upstage: Solar Mini 4.5 finish_reason=length; retrying with ${increasedTokens} tokens (was ${routeMaxTokens}).\n`
              );
              available.splice(candidateIndex + 1, 0, {
                ...candidate,
                solarMiniTokenRetry: true,
                maxTokensOverride: increasedTokens,
              });
              continue;
            }
            errors.push(`kilo/${candidate.model}: incomplete completion (finish_reason=length)`);
            continue;
          }
          if (result?.content && result.finishReason === 'stop') {
            const resolvedModel = result.model ?? candidate.model;
            if (!available.some((entry) => entry.source === 'kilo' && entry.model === resolvedModel)) {
              errors.push(`kilo/${candidate.model}: response resolved to missing or unverified model ${resolvedModel}`);
              continue;
            }
            return {
              source: candidate.source,
              model: resolvedModel,
              content: result.content,
              finishReason: result.finishReason,
              usage: result.usage ?? null,
              requestCounts: requestCounts(),
            };
          }
          noteOutage(candidate, result);
          await recordAttributableFailure(candidate, result);
          errors.push(`kilo/${candidate.model}: ${result?.error ?? 'incomplete completion'}`);
          if (result?.exhaustSource) exhausted.add(candidate.source);
        } catch (error) {
          if (error.costSafetyStopHandled) throw error;
          if (error.reportedCost === true || hasReportedNonZeroCost(error.usage)) {
            await stopForReportedCost(candidate);
          }
          if (error.safetyStop) throw error;
          if (isContentPolicyError(error)) stopForContentPolicy(candidate);
          if (error.status === 401 || error.status === 402) {
            exhausted.add(candidate.source);
            errors.push(`kilo/${candidate.model}: ${sanitizeErrorMessage(error.message)}`);
            continue;
          }
          if (error.status === 429) {
            await persistKiloRateLimit();
            errors.push(`kilo/${candidate.model}: ${sanitizeErrorMessage(error.message)}`);
            continue;
          }
          noteOutage(candidate, error);
          await recordAttributableFailure(candidate, error);
          errors.push(`kilo/${candidate.model}: ${sanitizeErrorMessage(error.message)}`);
          if (error.exhaustSource || error.code === 'ENOENT' || error.code === 'KILO_SPAWN') {
            exhausted.add(candidate.source);
          }
        }
        if (exhausted.has(candidate.source)) continue;
        const attemptNumber = attempts.get(candidate.source) ?? 0;
        const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
        await waitForKiloBackoff(backoffMs);
        continue;
      }
      if (candidate.source === 'groq') {
        const effectiveMaxTokens = Math.max(routeMaxTokens, 1024);
        for (const key of groqKeys) {
          if (exhaustedGroqKeys.has(key)) continue;
          let response;
          try {
            response = await fetchImpl(GROQ_CHAT, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
              },
              signal: AbortSignal.timeout(routeTimeoutMs),
              body: JSON.stringify({
                model: candidate.model,
                messages: [{ role: 'user', content: prompt }],
                max_tokens: effectiveMaxTokens,
                reasoning_effort: 'low',
              }),
            });
          } catch (error) {
            const retryAfter = retryAfterHint(response);
            errors.push(
              `groq/${candidate.model}: ${sanitizeErrorMessage(error.message)}${retryAfter ? ` (Retry-After: ${retryAfter})` : ''}`
            );
            const attemptNumber = attempts.get(candidate.source) ?? 0;
            const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
            await delay(backoffMs);
            continue;
          }
          let payload;
          try {
            payload = await readBoundedJson(response, MAX_COMPLETION_RESPONSE_BYTES, 'Model response');
          } catch (error) {
            const retryAfter = retryAfterHint(response);
            errors.push(
              `groq/${candidate.model}: ${sanitizeErrorMessage(error.message)}${retryAfter ? ` (Retry-After: ${retryAfter})` : ''}`
            );
            if (isPerKeyFailure(response.status)) exhaustedGroqKeys.add(key);
            const attemptNumber = attempts.get(candidate.source) ?? 0;
            const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
            await delay(backoffMs);
            continue;
          }
          if (hasReportedNonZeroCost(payload?.usage)) {
            const message = `groq/${candidate.model}: provider reported non-zero or invalid usage cost; refusing further requests. Requests attempted: ${JSON.stringify(requestCounts())}`;
            try {
              await quarantineReportedCost('groq', candidate.model, quarantineFile);
            } catch (error) {
              throw new Error(`${message} Persistent quarantine failed: ${error.message}`, { cause: error });
            }
            throw new Error(message);
          }
          if (isContentPolicyError(payload)) stopForContentPolicy(candidate);
          const choice = payload?.choices?.[0];
          const content = choice?.message?.content;
          const finishReason = choice?.finish_reason;
          if (response.ok && typeof content === 'string' && content.trim() && finishReason === 'stop') {
            const resolvedModel = payload.model;
            const stillFree = available.some(
              (entry) => entry.source === candidate.source && entry.model === resolvedModel
            );
            if (!stillFree) {
              errors.push(
                `groq/${candidate.model}: response resolved to missing or unverified model ${resolvedModel ?? '(missing)'}`
              );
              const attemptNumber = attempts.get(candidate.source) ?? 0;
              const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
              await delay(backoffMs);
              continue;
            }
            return {
              source: candidate.source,
              model: resolvedModel,
              content,
              finishReason,
              usage: payload.usage ?? null,
              requestCounts: requestCounts(),
              groqKeysAvailable: groqKeys.length - exhaustedGroqKeys.size,
            };
          }
          if (response.ok && typeof content === 'string' && content.trim() && finishReason !== 'stop') {
            errors.push(`groq/${candidate.model}: incomplete completion (finish_reason=${finishReason ?? 'missing'})`);
            const attemptNumber = attempts.get(candidate.source) ?? 0;
            const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
            await delay(backoffMs);
            continue;
          }
          const reason = response.ok
            ? `empty completion${finishReason ? ` (finish_reason=${finishReason})` : ''}`
            : failureReason(response, payload);
          errors.push(`groq/${candidate.model}: ${reason}`);
          if (response.status >= 500 && hasUpstreamProviderMetadata(payload)) {
            const failure = await recordAttributableFailure(candidate, {
              status: response.status,
              modelAttributable: true,
            });
            if (failure && failure.quarantineHours !== null) {
              exhausted.add('groq');
              break;
            }
          }
          if (isPerKeyFailure(response.status)) exhaustedGroqKeys.add(key);
          const attemptNumber = attempts.get(candidate.source) ?? 0;
          const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
          await delay(backoffMs);
        }
        if (groqKeys.every((key) => exhaustedGroqKeys.has(key))) exhausted.add('groq');
        continue;
      }
      if (candidate.source === 'opencode') {
        try {
          const effectiveMaxTokens = candidate.maxTokensOverride ?? routeMaxTokens;
          const result = await runOpenCode({
            command: opencodeCommand,
            model: candidate.model,
            prompt,
            maxTokens: effectiveMaxTokens,
            timeoutMs: routeTimeoutMs,
            ...(candidate.providerOwned === true ? { providerOwned: true } : {}),
          });
          if (result?.safetyStop || hasReportedNonZeroCost(result?.usage)) {
            await stopForReportedCost(candidate);
          }
          if (isContentPolicyError(result)) stopForContentPolicy(candidate);
          if (result?.finishReason === 'length') {
            const isSolarMini = candidate.model === SOLAR_MINI_4_5_MODEL;
            const alreadyRetried = candidate.solarMiniTokenRetry === true;
            const increasedTokens = increasedSolarMiniMaxTokens(routeMaxTokens);
            if (isSolarMini && !alreadyRetried && increasedTokens !== null) {
              stderr.write(
                `Upstage: Solar Mini 4.5 finish_reason=length; retrying with ${increasedTokens} tokens (was ${effectiveMaxTokens}).\n`
              );
              available.splice(candidateIndex + 1, 0, {
                ...candidate,
                solarMiniTokenRetry: true,
                maxTokensOverride: increasedTokens,
              });
              continue;
            }
            errors.push(`opencode/${candidate.model}: incomplete completion (finish_reason=length)`);
            continue;
          }
          if (result?.content && result.finishReason === 'stop') {
            const resolvedModel = result.model ?? candidate.model;
            if (!available.some((entry) => entry.source === 'opencode' && entry.model === resolvedModel)) {
              errors.push(
                `opencode/${candidate.model}: response resolved to missing or unverified model ${resolvedModel}`
              );
              continue;
            }
            return {
              source: candidate.source,
              model: resolvedModel,
              content: result.content,
              finishReason: result.finishReason,
              usage: result.usage ?? null,
              requestCounts: requestCounts(),
            };
          }
          errors.push(`opencode/${candidate.model}: ${result?.error ?? 'incomplete completion'}`);
          const metadata = openCodeErrorMetadata(result);
          if (!metadata.accountQuota) noteOutage(candidate, openCodeRouteFailure(metadata));
          if (metadata.accountQuota) {
            exhausted.add('opencode');
            stderr.write(
              'OpenCode reported provider.free-limit; skipping OpenCode for this run without a persistent cooldown.\n'
            );
          } else if (metadata.modelAttributable && metadata.status !== null) {
            const failure = await recordAttributableFailure(candidate, metadata, { include429: true });
            if (failure && failure.quarantineHours !== null) continue;
          }
          if (
            metadata.status === 429 &&
            metadata.modelAttributable &&
            !metadata.accountQuota &&
            !candidate.retryAttempt
          ) {
            const retryAfterMs = openCodeRetryDelayMs(metadata);
            if (retryAfterMs === null || retryAfterMs <= MAX_OPENCODE_RETRY_AFTER_MS) {
              await waitForRetryAfter(retryAfterMs ?? 1000);
              available.splice(candidateIndex + 1, 0, { ...candidate, retryAttempt: true });
            }
          }
        } catch (error) {
          if (error.costSafetyStopHandled) throw error;
          if (error.reportedCost === true || hasReportedNonZeroCost(error.usage)) {
            await stopForReportedCost(candidate);
          }
          if (error.safetyStop) throw error;
          if (isContentPolicyError(error)) stopForContentPolicy(candidate);
          errors.push(`opencode/${candidate.model}: ${sanitizeErrorMessage(error.message)}`);
          const metadata = openCodeErrorMetadata(error);
          if (!metadata.accountQuota) noteOutage(candidate, openCodeRouteFailure(metadata));
          if (error.code === 'ENOENT') exhausted.add(candidate.source);
          if (metadata.accountQuota) exhausted.add('opencode');
          if (metadata.modelAttributable && metadata.status !== null && !metadata.accountQuota) {
            const failure = await recordAttributableFailure(candidate, metadata, { include429: true });
            if (failure && failure.quarantineHours !== null) continue;
          }
          if (
            metadata.status === 429 &&
            metadata.modelAttributable &&
            !metadata.accountQuota &&
            !candidate.retryAttempt
          ) {
            const retryAfterMs = openCodeRetryDelayMs(metadata);
            if (retryAfterMs === null || retryAfterMs <= MAX_OPENCODE_RETRY_AFTER_MS) {
              await waitForRetryAfter(retryAfterMs ?? 1000);
              available.splice(candidateIndex + 1, 0, { ...candidate, retryAttempt: true });
            }
          }
        }
        const attemptNumber = attempts.get(candidate.source) ?? 0;
        const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
        await delay(backoffMs);
        continue;
      }
      const url = OPENROUTER_CHAT;
      const headers = { 'Content-Type': 'application/json' };
      if (candidate.source === 'openrouter') headers.Authorization = `Bearer ${activeOpenRouterKey}`;
      const quotaWasPositive = candidate.source === 'openrouter' && openRouterQuotaKnownPositive;
      const effectiveMaxTokens = candidate.maxTokensOverride ?? routeMaxTokens;
      let response;
      const requestStartedAt = Date.now();
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(routeTimeoutMs),
          body: JSON.stringify({
            model: candidate.model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: effectiveMaxTokens,
            ...(routeProfile.reasoningEffort ? { reasoning: { effort: routeProfile.reasoningEffort } } : {}),
          }),
        });
      } catch (error) {
        const retryAfter = retryAfterHint(response);
        errors.push(
          `${candidate.source}/${candidate.model}: ${sanitizeErrorMessage(error.message)}${retryAfter ? ` (Retry-After: ${retryAfter})` : ''}`
        );
        if (candidate.source === 'openrouter') await refreshOpenRouterQuotaAfterAttempt();
        if (exhausted.has(candidate.source)) continue;
        const attemptNumber = attempts.get(candidate.source) ?? 0;
        const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
        await delay(backoffMs);
        continue;
      }
      let payload;
      try {
        payload = await readBoundedJson(response, MAX_COMPLETION_RESPONSE_BYTES, 'Model response');
      } catch (error) {
        const retryAfter = retryAfterHint(response);
        errors.push(
          `${candidate.source}/${candidate.model}: ${sanitizeErrorMessage(error.message)}${retryAfter ? ` (Retry-After: ${retryAfter})` : ''}`
        );
        const retryDecision = await handleOpenRouterFailure({
          candidate,
          response,
          payload: null,
          quotaWasPositive,
          retryAttempt: candidate.retryAttempt === true,
          requestStartedAt,
        });
        if (retryDecision.retry) {
          if (!retryDecision.authRefresh) openRouterRetryCount += 1;
          if (retryDecision.delayMs > 0) await waitForRetryAfter(retryDecision.delayMs);
          available.splice(candidateIndex + 1, 0, {
            ...candidate,
            ...(retryDecision.authRefresh ? { authRetryAttempt: true } : { retryAttempt: true }),
          });
          continue;
        }
        const attemptNumber = attempts.get(candidate.source) ?? 0;
        const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
        await delay(backoffMs);
        continue;
      }
      if (hasReportedNonZeroCost(payload?.usage)) {
        const message = `${candidate.source}/${candidate.model}: provider reported non-zero or invalid usage cost; refusing further requests. Requests attempted: ${JSON.stringify(requestCounts())}`;
        try {
          await quarantineReportedCost(candidate.source, candidate.model, quarantineFile);
        } catch (error) {
          throw new Error(`${message} Persistent quarantine failed: ${error.message}`, { cause: error });
        }
        throw new Error(message);
      }
      if (isContentPolicyError(payload)) {
        throw new Error(
          `${candidate.source}/${candidate.model}: provider content policy rejected or filtered this request (HTTP ${response.status}). Requests attempted: ${JSON.stringify(requestCounts())}`
        );
      }
      const choice = payload?.choices?.[0];
      const content = choice?.message?.content;
      const finishReason = choice?.finish_reason;
      if (
        candidate.source === 'openrouter' &&
        response.ok &&
        (hasTransientOpenRouterProviderError(payload) || hasOpenRouterQuotaFailure(response, payload, finishReason))
      ) {
        errors.push(`${candidate.source}/${candidate.model}: ${failureReason(response, payload)}`);
        const retryDecision = await handleOpenRouterFailure({
          candidate,
          response,
          payload,
          quotaWasPositive,
          retryAttempt: candidate.retryAttempt === true,
          requestStartedAt,
        });
        if (retryDecision.retry) {
          if (!retryDecision.authRefresh) openRouterRetryCount += 1;
          if (retryDecision.delayMs > 0) await waitForRetryAfter(retryDecision.delayMs);
          available.splice(candidateIndex + 1, 0, {
            ...candidate,
            ...(retryDecision.authRefresh ? { authRetryAttempt: true } : { retryAttempt: true }),
          });
        }
        continue;
      }
      if (response.ok && finishReason === 'length' && candidate.source === 'openrouter') {
        const isSolarMini = candidate.model === SOLAR_MINI_4_5_MODEL;
        const alreadyRetried = candidate.solarMiniTokenRetry === true;
        const increasedTokens = increasedSolarMiniMaxTokens(routeMaxTokens);
        if (isSolarMini && !alreadyRetried && increasedTokens !== null) {
          const quotaAvailable = await refreshOpenRouterQuotaAfterAttempt();
          if (quotaAvailable) {
            stderr.write(
              `Upstage: Solar Mini 4.5 finish_reason=length; retrying with ${increasedTokens} tokens (was ${routeMaxTokens}).\n`
            );
            available.splice(candidateIndex + 1, 0, {
              ...candidate,
              solarMiniTokenRetry: true,
              maxTokensOverride: increasedTokens,
            });
            continue;
          }
        }
        await refreshOpenRouterQuotaAfterAttempt();
      }
      if (response.ok && typeof content === 'string' && content.trim() && finishReason === 'stop') {
        const resolvedModel = payload.model;
        const stillFree = available.some((entry) => entry.source === candidate.source && entry.model === resolvedModel);
        if (!stillFree) {
          errors.push(
            `${candidate.source}/${candidate.model}: response resolved to missing or unverified model ${resolvedModel ?? '(missing)'}`
          );
          if (candidate.source === 'openrouter') await refreshOpenRouterQuotaAfterAttempt();
          if (candidate.source === 'openrouter' && !openRouterQuotaKnownPositive) exhausted.add('openrouter');
          if (exhausted.has(candidate.source)) continue;
          const attemptNumber = attempts.get(candidate.source) ?? 0;
          const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
          await delay(backoffMs);
          continue;
        }
        return {
          source: candidate.source,
          model: resolvedModel,
          content,
          finishReason,
          usage: payload.usage ?? null,
          requestCounts: requestCounts(),
        };
      }
      if (response.ok && typeof content === 'string' && content.trim() && finishReason !== 'stop') {
        noteOutage(candidate, openRouterRouteFailure(response, payload));
        if (candidate.source === 'openrouter') await refreshOpenRouterQuotaAfterAttempt();
        errors.push(
          `${candidate.source}/${candidate.model}: incomplete completion (finish_reason=${finishReason ?? 'missing'})`
        );
        if (candidate.source === 'openrouter' && !openRouterQuotaKnownPositive) exhausted.add('openrouter');
        if (exhausted.has(candidate.source)) continue;
        const attemptNumber = attempts.get(candidate.source) ?? 0;
        const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
        await delay(backoffMs);
        continue;
      }
      const reason = response.ok
        ? `empty completion${finishReason ? ` (finish_reason=${finishReason})` : ''}`
        : failureReason(response, payload);
      errors.push(`${candidate.source}/${candidate.model}: ${reason}`);
      const retryDecision = await handleOpenRouterFailure({
        candidate,
        response,
        payload,
        quotaWasPositive,
        retryAttempt: candidate.retryAttempt === true,
        requestStartedAt,
      });
      if (
        (response.status === 401 && !retryDecision.authRefresh) ||
        (candidate.source === 'groq' && (response.status === 402 || response.status === 429))
      )
        exhausted.add(candidate.source);
      if (retryDecision.retry) {
        if (!retryDecision.authRefresh) openRouterRetryCount += 1;
        if (retryDecision.delayMs > 0) await waitForRetryAfter(retryDecision.delayMs);
        available.splice(candidateIndex + 1, 0, {
          ...candidate,
          ...(retryDecision.authRefresh ? { authRetryAttempt: true } : { retryAttempt: true }),
        });
        continue;
      }
      const attemptNumber = attempts.get(candidate.source) ?? 0;
      const backoffMs = Math.min(100 * Math.pow(2, attemptNumber - 1), 2000) + Math.random() * 100;
      await delay(backoffMs);
    }
    allFreeExhausted = true;
    throw new Error(
      `No free model completed the request. Requests attempted: ${JSON.stringify(requestCounts())}. ${errors.map((e) => sanitizeErrorMessage(e)).join(' | ') || 'No eligible free models were available.'}`
    );
  } finally {
    if (allFreeExhausted) {
      await onAllFreeExhausted({ requestCounts: requestCounts(), errors: errors.map((e) => sanitizeErrorMessage(e)) });
    }
  }
}

function usage() {
  return (
    'Usage: node scripts/free-model-pool.mjs --help\n' +
    'Usage: node scripts/free-model-pool.mjs --list [--limit N]\n' +
    '       node scripts/free-model-pool.mjs --prompt-file PATH [--provider ID] [--model ID] [--max-tokens N] [--output-file PATH]\n' +
    '       node scripts/free-model-pool.mjs --openrouter-quota\n' +
    '       node scripts/free-model-pool.mjs --probe-groq [--groq-key-dir DIR] [--groq-key-files PATH1,PATH2]\n' +
    '       node scripts/free-research.mjs --prompt-file PATH --url-list PATH --output-file PATH [--max-tokens N]\n' +
    '--list fetches public model catalogs; configured=null means local CLI credentials were not checked.\n' +
    'configured=false means provider credentials/opt-in are missing, not that a model is invalid.\n' +
    'Strength determines routing priority: Nemotron 3 Ultra routes are attempted first, then exact Upstage: Solar Mini 4.5 routes, then weaker models. Nemotron 3 Ultra gets 15 minutes; its OpenRouter :free route requests high reasoning and 65,536 output tokens. Solar Mini 4.5 requests use high reasoning where supported, at least 4,096 output tokens, and a 30-minute timeout. Other routes default to 1,200 tokens; Groq keeps its 1,024-token reasoning floor.\n' +
    'Kilo completions use the authenticated Kilo CLI; set KILO_CLI only when its automatic discovery fails.\n' +
    'When both --provider and --model are set, only that exact pair is eligible; either flag alone limits only that dimension.\n' +
    'Solar Mini 4.5 inference uses 30 minutes and Nemotron 3 Ultra 15; other inference uses five minutes. Catalog and quota checks use 15 seconds.\n' +
    'Groq routing requires GROQ_API_KEY and GROQ_FREE_PLAN=1 because its catalog does not expose free pricing.\n' +
    'OpenCode free models run through the opencode CLI with tool permissions denied.\n' +
    '--openrouter-quota reports the server-side daily free-model request count without sending an inference request.\n' +
    '--probe-groq probes one or more Groq API keys to verify authentication; --groq-key-dir discovers api_key files in a directory (default ~/.config/groq); --groq-key-files is a comma-separated list of explicit key file paths. GROQ_API_KEYS (comma-separated) or GROQ_API_KEY may also supply keys directly. No inference request is sent.\n' +
    'With multiple Groq keys, the pool rotates to the next key on HTTP 401/402/429; a permanently invalid key (401) is retired for the run while a single account is never reused to evade its per-account limits.\n' +
    '--help prints this usage without making a network request.\n'
  );
}

export async function main(
  args = process.argv.slice(2),
  {
    fetchImpl = fetch,
    openRouterKey = process.env.OPENROUTER_API_KEY,
    readWindowsUserOpenRouterKey = readWindowsUserOpenRouterKeyFromHost,
    groqApiKey = process.env.GROQ_API_KEY,
    groqApiKeys = process.env.GROQ_API_KEYS
      ? process.env.GROQ_API_KEYS.split(',')
          .map((k) => k.trim())
          .filter(Boolean)
      : [],
    groqFreePlan = process.env.GROQ_FREE_PLAN === '1',
    kiloCommand,
    runKilo = runKiloCompletion,
    opencodeCommand = process.env.OPENCODE_CLI ?? 'opencode',
    runOpenCode = runOpenCodeCompletion,
    quarantineFile = DEFAULT_QUARANTINE_FILE,
    poolStateFile,
    initializeLegacyQuarantine = true,
    stdout = process.stdout,
    stderr = process.stderr,
    groqKeyDir = join(homedir(), '.config', 'groq'),
    groqKeyFilePaths = [],
    probeGroqKeysImpl = probeGroqKeys,
  } = {}
) {
  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(`${usage()}\n`);
    return 0;
  }
  const list = args.includes('--list');
  const promptAt = args.indexOf('--prompt-file');
  const outputFileAt = args.indexOf('--output-file');
  const limitAt = args.indexOf('--limit');
  const tokenAt = args.indexOf('--max-tokens');
  const providerAt = args.indexOf('--provider');
  const modelAt = args.indexOf('--model');
  const probeGroq = args.includes('--probe-groq');
  const groqKeyDirAt = args.indexOf('--groq-key-dir');
  const groqKeyFilesAt = args.indexOf('--groq-key-files');
  if (args.includes('--openrouter-quota')) {
    if (args.length !== 1) {
      stderr.write(`${usage()}\n`);
      return 2;
    }
    let activeOpenRouterKey = openRouterKey ?? '';
    let keyRefreshAttempted = false;
    const readChangedWindowsKey = async () => {
      if (keyRefreshAttempted) return false;
      keyRefreshAttempted = true;
      let candidateKey;
      try {
        candidateKey = await readWindowsUserOpenRouterKey();
      } catch {
        return false;
      }
      if (typeof candidateKey !== 'string') return false;
      const refreshedKey = candidateKey.trim();
      if (!refreshedKey || refreshedKey === activeOpenRouterKey) return false;
      activeOpenRouterKey = refreshedKey;
      return true;
    };
    if (!activeOpenRouterKey) await readChangedWindowsKey();
    let quota = await probeOpenRouterQuota({ fetchImpl, openRouterKey: activeOpenRouterKey });
    if (quota.reason === 'http_401' && (await readChangedWindowsKey())) {
      quota = await probeOpenRouterQuota({ fetchImpl, openRouterKey: activeOpenRouterKey });
    }
    if (quota.reason !== 'ok') {
      if (quota.reason === 'no_key') {
        stderr.write(
          'OPENROUTER_API_KEY is missing or empty in this process; provide it through a secret manager or this shell environment. No request or inference was sent.\n'
        );
        return 2;
      }
      if (quota.reason === 'http_429') {
        stderr.write(
          'OpenRouter rate-limited the quota request with HTTP 429. Wait before retrying; if it continues, check OpenRouter status. No inference request was sent.\n'
        );
        return 2;
      }
      if (/^http_5\d\d$/.test(quota.reason)) {
        stderr.write(
          'OpenRouter returned a server error for the quota request; check OpenRouter status and try again later. No inference request was sent.\n'
        );
        return 2;
      }
      if (quota.reason === 'http_401') {
        stderr.write(
          'OpenRouter rejected the quota request with HTTP 401. This usually means the bearer key was missing or not accepted, though OpenRouter has documented an infrastructure incident that also returned 401 for authorization lookup failures. Check status if unexpected and confirm the key is active if the error persists. No inference request was sent.\n'
        );
        return 2;
      }
      stderr.write(
        `Unable to read OpenRouter daily quota (${sanitizeErrorMessage(quota.reason)}${quota.detail ? `: ${sanitizeErrorMessage(quota.detail)}` : ''}); check OpenRouter status and network. No inference request was sent.\n`
      );
      return 2;
    }
    const sanitizedQuota = sanitizeForLogging(quota);
    stdout.write(
      `${JSON.stringify({
        provider: 'openrouter',
        counter: 'free_model_daily_requests',
        checkedAt: new Date().toISOString(),
        ...sanitizedQuota,
      })}\n`
    );
    return 0;
  }
  const knownOptions = new Set([
    '--list',
    '--prompt-file',
    '--output-file',
    '--limit',
    '--max-tokens',
    '--provider',
    '--model',
    '--probe-groq',
    '--groq-key-dir',
    '--groq-key-files',
  ]);
  const unknownOption = args.find((arg) => arg.startsWith('--') && !knownOptions.has(arg));
  if (unknownOption) {
    stderr.write(`Unknown option: ${unknownOption}\n${usage()}\n`);
    return 2;
  }
  const hasValue = (index) => index < 0 || (args[index + 1] && !args[index + 1].startsWith('--'));
  if (
    (!list && promptAt < 0 && !probeGroq) ||
    (list && (promptAt >= 0 || providerAt >= 0 || modelAt >= 0)) ||
    (probeGroq && (list || promptAt >= 0 || providerAt >= 0 || modelAt >= 0)) ||
    ((providerAt >= 0 || modelAt >= 0) && promptAt < 0) ||
    (promptAt >= 0 && !hasValue(promptAt)) ||
    (providerAt >= 0 && !hasValue(providerAt)) ||
    (modelAt >= 0 && !hasValue(modelAt)) ||
    (outputFileAt >= 0 && !hasValue(outputFileAt)) ||
    (limitAt >= 0 && !hasValue(limitAt)) ||
    (tokenAt >= 0 && !hasValue(tokenAt)) ||
    (groqKeyDirAt >= 0 && !hasValue(groqKeyDirAt)) ||
    (groqKeyFilesAt >= 0 && !hasValue(groqKeyFilesAt))
  ) {
    stderr.write(`${usage()}\n`);
    return 2;
  }
  const provider = providerAt >= 0 ? args[providerAt + 1] : undefined;
  if (provider !== undefined && !PROVIDER_SOURCES.has(provider)) {
    stderr.write('--provider must be one of: ' + [...PROVIDER_SOURCES].join(', ') + '.\n');
    return 2;
  }
  const model = modelAt >= 0 ? args[modelAt + 1] : undefined;
  if (model !== undefined && !MODEL_ID_PATTERN.test(model)) {
    stderr.write('--model must be a model ID from the verified provider catalog.\n');
    return 2;
  }
  if (probeGroq) {
    const effectiveKeyDir = groqKeyDirAt >= 0 ? args[groqKeyDirAt + 1] : groqKeyDir;
    let filePaths = groqKeyFilePaths;
    if (groqKeyFilesAt >= 0) {
      filePaths = args[groqKeyFilesAt + 1]
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
    }
    let results;
    if (filePaths.length > 0) {
      results = [];
      for (const filePath of filePaths) {
        let key;
        try {
          key = await loadGroqKeyFromFile(filePath);
        } catch (error) {
          results.push({
            keyFile: filePath,
            ok: false,
            reason: 'file_error',
            detail: sanitizeErrorMessage(error.message),
          });
          continue;
        }
        const probed = await probeGroqKey({ fetchImpl, groqApiKey: key });
        results.push({ keyFile: filePath, ...probed });
      }
    } else {
      results = await probeGroqKeysImpl({ fetchImpl, keyDir: effectiveKeyDir });
    }
    const sanitizedResults = sanitizeForLogging({ checkedAt: new Date().toISOString(), keys: results });
    stdout.write(`${JSON.stringify(sanitizedResults, null, 2)}\n`);
    return 0;
  }
  const effectiveKiloCommand = kiloCommand === '' ? '' : (kiloCommand ?? (await resolveKiloCli()));
  if (list) {
    const effectiveGroqKeys = groqApiKeys.length > 0 ? groqApiKeys : groqApiKey ? [groqApiKey] : [];
    const groqConfigured = effectiveGroqKeys.length > 0 && groqFreePlan;
    const candidates = await loadCatalogs({
      fetchImpl,
      openRouterKey,
      groqApiKey: effectiveGroqKeys[0] ?? '',
      groqApiKeys: groqFreePlan ? effectiveGroqKeys : [],
      includeGroq: Boolean(effectiveGroqKeys[0]),
      quarantineFile,
      includeOpenRouterCatalog: true,
      initializeLegacyQuarantine,
      onCatalogError: (source, error) =>
        stderr.write(`${source} catalog unavailable: ${sanitizeErrorMessage(error.message)}\n`),
    });
    const limit = limitAt >= 0 ? Math.max(1, Number(args[limitAt + 1]) || 1) : candidates.length;
    const configured = (source) => {
      if (source === 'kilo') return effectiveKiloCommand ? null : false;
      if (source === 'openrouter') return Boolean(openRouterKey);
      if (source === 'opencode') return null;
      return source === 'groq' && groqConfigured;
    };
    const listed = orderFreeModelRoutes(candidates)
      .slice(0, limit)
      .map((entry) => ({ ...entry, priority: modelStrengthRank(entry.model), configured: configured(entry.source) }));
    stdout.write(`${JSON.stringify(listed, null, 2)}\n`);
    return 0;
  }
  let prompt;
  try {
    prompt = await readBoundedPrompt(args[promptAt + 1]);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }
  const maxTokens = tokenAt >= 0 ? Number(args[tokenAt + 1]) : undefined;
  if (
    maxTokens !== undefined &&
    (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_COMPLETION_TOKENS)
  ) {
    stderr.write(`--max-tokens must be an integer from 1 to ${MAX_COMPLETION_TOKENS}.\n`);
    return 2;
  }
  const result = await completeWithFreeModel(prompt, {
    fetchImpl,
    openRouterKey,
    groqApiKey,
    groqApiKeys,
    groqFreePlan,
    provider,
    model,
    kiloCommand: effectiveKiloCommand,
    runKilo,
    opencodeCommand,
    runOpenCode,
    maxTokens,
    quarantineFile,
    poolStateFile,
    initializeLegacyQuarantine,
    onCatalogError: (source, error) =>
      stderr.write(`${source} catalog unavailable: ${sanitizeErrorMessage(error.message)}\n`),
    onOpenRouterQuota: ({ used, limit, remaining }) =>
      stderr.write(
        `OpenRouter free requests: ${used}/${limit} used, ${remaining} remaining at ${new Date().toISOString()} (server snapshot).\n`
      ),
    stderr,
  });
  const output = [
    `[${result.source}/${result.model}]`,
    `Finish reason: ${result.finishReason}`,
    `Usage: ${JSON.stringify(result.usage)}`,
    `Requests attempted (this run): ${JSON.stringify(result.requestCounts)}`,
    ...(result.groqKeysAvailable ? [`Groq keys available: ${result.groqKeysAvailable}`] : []),
    '',
    result.content,
    '',
  ].join('\n');
  if (outputFileAt >= 0) {
    const outPath = args[outputFileAt + 1];
    await writeFile(outPath, output, 'utf8');
    stderr.write(`Result written to ${outPath}\n`);
  } else {
    stdout.write(output);
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${sanitizeErrorMessage(error.message)}\n`);
      process.exitCode = 1;
    });
}
