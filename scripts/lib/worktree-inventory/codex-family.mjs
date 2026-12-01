/**
 * Read-only ownership evidence for Codex sessions named by a commit's `Chat:`
 * trailer. The worktree inventory's Kilo histories cannot see this host's
 * sessions, so disposal rechecks the exact trailer on the current tip and walks
 * the Codex family before it removes the checkout.
 *
 * `thread_spawn_edges.status` is intentionally ignored: observed Codex stores
 * retain `open` for children whose rollout already contains `task_complete`.
 * Rollout event order is the completion evidence. Unknown formats fail closed.
 * A complete transcript family is not proof that no process or editor remains
 * live; disposal callers must independently enforce overlay, process, handle,
 * and ownership checks.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAIL_LINES = 500;
const MAX_TAIL_BYTES = 16 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_DECOMPRESS_STDERR_BYTES = 64 * 1024;
const DECOMPRESS_TIMEOUT_MS = 15_000;
const READ_BLOCK_BYTES = 64 * 1024;
const FILE_SNAPSHOT_FIELDS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const CODEX_ZSTD_TAIL_SCRIPT = `
const fs = require('node:fs');
const { createZstdDecompress } = require('node:zlib');
const inputPath = process.argv[1];
const maxOutputBytes = Number(process.argv[2]);
const maxTailBytes = Number(process.argv[3]);
const decoder = createZstdDecompress();
let input;
let decodedBytes = 0;
let tailChunks = [];
let tailLength = 0;
let failed = false;
function fail(error) {
  if (failed) return;
  failed = true;
  process.exitCode = 1;
  process.stderr.write(String(error?.message || error).slice(0, 1024));
  input?.destroy();
  decoder.destroy();
}
decoder.on('data', (chunk) => {
  if (failed) return;
  decodedBytes += chunk.length;
  if (decodedBytes > maxOutputBytes) {
    fail(new Error('Decompressed Codex rollout exceeds the safety limit'));
    return;
  }
  if (chunk.length >= maxTailBytes) {
    tailChunks = [chunk.subarray(chunk.length - maxTailBytes)];
    tailLength = maxTailBytes;
    return;
  }
  tailChunks.push(chunk);
  tailLength += chunk.length;
  while (tailLength > maxTailBytes) {
    const excess = tailLength - maxTailBytes;
    const first = tailChunks[0];
    if (first.length <= excess) {
      tailChunks.shift();
      tailLength -= first.length;
    } else {
      tailChunks[0] = first.subarray(excess);
      tailLength -= excess;
    }
  }
});
decoder.on('error', fail);
decoder.on('end', () => {
  if (!failed) process.stdout.write(Buffer.concat(tailChunks, tailLength));
});
input = fs.createReadStream(inputPath);
input.on('error', fail);
input.pipe(decoder);
`;

const WSL_CODEX_SNAPSHOT_SCRIPT = [
  'import base64, json, sqlite3, sys',
  'from pathlib import Path',
  'db_path = base64.b64decode(sys.argv[1]).decode("utf-8")',
  'uri = Path(db_path).as_uri() + "?mode=ro"',
  'db = sqlite3.connect(uri, uri=True, timeout=15)',
  'db.row_factory = sqlite3.Row',
  'db.execute("PRAGMA query_only = ON")',
  'db.execute("BEGIN")',
  'backfill = db.execute("SELECT status FROM backfill_state WHERE id = 1").fetchone()',
  'threads = [dict(row) for row in db.execute("SELECT id, rollout_path, attached_thread_parent_id FROM threads")]',
  'edges = [dict(row) for row in db.execute("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges")]',
  'print(json.dumps({"backfill": dict(backfill) if backfill else None, "threads": threads, "edges": edges}))',
  'db.close()',
].join(';');

function snapshotDatabase(snapshot) {
  return {
    prepare(sql) {
      if (sql === 'SELECT status FROM backfill_state WHERE id = 1') {
        return { get: () => snapshot.backfill ?? undefined };
      }
      if (sql === 'SELECT id, rollout_path, attached_thread_parent_id FROM threads') {
        return { all: () => snapshot.threads };
      }
      if (sql === 'SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges') {
        return { all: () => snapshot.edges };
      }
      throw new Error('unsupported query against read-only Codex snapshot');
    },
    close() {},
  };
}

function defaultWslPathToWindows(path) {
  const result = spawnSync('wslpath', ['-w', path], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('wslpath could not map the mounted Codex database: ' + result.error.message);
  if (result.status !== 0) {
    throw new Error('wslpath could not map the mounted Codex database (exit ' + (result.status ?? 'unknown') + ')');
  }
  const mapped = result.stdout.trim();
  if (!win32.isAbsolute(mapped)) throw new Error('wslpath did not return an absolute Windows database path');
  return mapped;
}

export function openWslCodexDatabase(
  dbPath,
  { run = spawnSync, wslPathToWindows = defaultWslPathToWindows, windowsPathToWsl = defaultWindowsPathToWsl } = {}
) {
  const windowsDbPath = wslPathToWindows(dbPath);
  const commandPath = windowsPathToWsl('C:\\Windows\\System32\\cmd.exe');
  const pathBase64 = Buffer.from(windowsDbPath, 'utf8').toString('base64');
  const result = run(commandPath, ['/c', 'python', '-c', WSL_CODEX_SNAPSHOT_SCRIPT, pathBase64], {
    encoding: 'utf8',
    timeout: 25_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error)
    throw new Error('Windows Python could not read the mounted Codex database: ' + result.error.message);
  if (result.status !== 0) {
    throw new Error(
      'Windows Python could not read the mounted Codex database (exit ' +
        (result.status ?? 'unknown') +
        (result.stderr ? ': ' + String(result.stderr).trim().slice(0, 200) : '') +
        ')'
    );
  }
  let snapshot;
  try {
    snapshot = JSON.parse(String(result.stdout ?? ''));
  } catch (error) {
    throw new Error('Windows Python returned an invalid Codex database snapshot: ' + error.message);
  }
  if (!Array.isArray(snapshot?.threads) || !Array.isArray(snapshot?.edges)) {
    throw new Error('Windows Python returned an incomplete Codex database snapshot');
  }
  return snapshotDatabase(snapshot);
}

function openCodexDatabase(dbPath) {
  if (
    process.platform === 'linux' &&
    (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) &&
    /^\/mnt\//i.test(dbPath)
  ) {
    return openWslCodexDatabase(dbPath);
  }
  return new DatabaseSync(dbPath, { readOnly: true });
}

function defaultWindowsPathToWsl(rolloutPath) {
  const result = spawnSync('wslpath', ['-u', rolloutPath], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('wslpath could not map the Windows Codex rollout path: ' + result.error.message);
  if (result.status !== 0) {
    throw new Error('wslpath could not map the Windows Codex rollout path (exit ' + (result.status ?? 'unknown') + ')');
  }
  const mapped = result.stdout.trim();
  if (!isAbsolute(mapped)) throw new Error('wslpath did not return an absolute Linux rollout path');
  return mapped;
}

/**
 * Resolve Codex rollout paths stored by a Windows host when the repository tools
 * run inside WSL. CODEX_HOME must point at the Windows .codex directory mounted
 * in WSL; readCodexRollout still checks that the mapped file stays inside it.
 */
export function resolveCodexRolloutPath(
  rolloutPath,
  baseDirectory,
  { platform = process.platform, env = process.env, convertWindowsPath = defaultWindowsPathToWsl } = {}
) {
  if (typeof rolloutPath !== 'string' || rolloutPath.length === 0) {
    throw new Error('Codex rollout path is empty or invalid');
  }
  const isAbsoluteForPlatform = platform === 'win32' ? win32.isAbsolute(rolloutPath) : posix.isAbsolute(rolloutPath);
  if (isAbsoluteForPlatform) return rolloutPath;
  if (win32.isAbsolute(rolloutPath)) {
    if (platform !== 'linux' || !(env.WSL_DISTRO_NAME || env.WSL_INTEROP)) {
      throw new Error('Windows-absolute Codex rollout paths require WSL');
    }
    return convertWindowsPath(rolloutPath);
  }
  return resolve(baseDirectory, rolloutPath);
}

function sameFileSnapshot(before, after) {
  return FILE_SNAPSHOT_FIELDS.every((field) => before[field] === after[field]);
}

export function isCodexThreadId(value) {
  return typeof value === 'string' && UUID.test(value.trim());
}

function normalizeCommandProcessId(value) {
  if (Number.isSafeInteger(value)) return value > 0 ? String(value) : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^-?\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isSafeInteger(numeric) && numeric > 0 ? String(numeric) : null;
  }
  return trimmed;
}

function normalizeCommandItemId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function commandExecutionIdentity(item) {
  const itemId = normalizeCommandItemId(item?.id);
  const processId = normalizeCommandProcessId(item?.process_id);
  if (itemId) return { key: `item:${itemId}`, itemId, processId };
  if (processId) return { key: `process:${processId}`, itemId: null, processId };
  return null;
}

function hasExplicitCommandCompletion(item) {
  if (item?.status === 'declined') return true;
  return ['completed', 'failed'].includes(item?.status) && Number.isSafeInteger(item?.exit_code);
}

function pendingCommandReason(pendingCommands) {
  const identities = [...pendingCommands.values()];
  if (identities.every((identity) => !identity.itemId)) {
    return `Codex command execution completion is unverified for process(es): ${identities
      .map((identity) => identity.processId)
      .join(', ')}`;
  }
  return `Codex command execution completion is unverified for execution(s): ${identities
    .map((identity) =>
      identity.itemId
        ? `item ${identity.itemId}${identity.processId ? ` (process ${identity.processId})` : ''}`
        : `process ${identity.processId}`
    )
    .join(', ')}`;
}

/** Select the most recently modified indexed Codex state database without reading its contents. */
export function resolveCodexStateDb({ env = process.env, home = homedir(), list = readdirSync, stat = statSync } = {}) {
  const codexHome = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, '.codex');
  let entries;
  try {
    entries = list(codexHome);
  } catch {
    return { path: join(codexHome, 'state_N.sqlite'), error: 'Codex state directory is unavailable' };
  }
  const candidates = entries
    .map((name) => ({ name, match: /^state_(\d+)\.sqlite$/.exec(name) }))
    .filter((entry) => entry.match)
    .map((entry) => {
      const path = join(codexHome, entry.name);
      const version = Number(entry.match[1]);
      try {
        const metadata = stat(path);
        return Number.isSafeInteger(version) && metadata.isFile() ? { path, version, mtimeMs: metadata.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.version - a.version);
  if (candidates.length === 0)
    return { path: join(codexHome, 'state_N.sqlite'), error: 'Codex state database is missing' };
  return { path: candidates[0].path, error: null };
}

/**
 * Determine whether the newest turn in one Codex rollout is terminal.
 * Completion or explicit abort is only trusted if no later user turn, task
 * start, turn context, assistant response, or tool call followed it. Only explicit
 * CommandExecution lifecycle events establish outstanding processes: nested
 * custom-tool output may contain session IDs belonging to another runtime.
 * A native command start remains outstanding until its matching completion,
 * even when it occurs after the terminal marker. Command item IDs take
 * precedence over process IDs because operating-system process IDs can be reused.
 * Once terminal, only explicitly recognized bookkeeping may follow; a new or
 * unknown event shape makes completion unproven until another recognized
 * terminal marker appears.
 */
export function codexRolloutState(text) {
  if (typeof text !== 'string' || text.length === 0) return { status: 'unproven', reason: 'empty rollout' };
  let latest = 'unproven';
  let terminalInvalidated = false;
  let parsedLines = 0;
  const pendingProcesses = new Map();
  const completedCommands = new Set();
  let commandProcessStateUnproven = false;
  let commandProcessIdentityAmbiguous = false;
  try {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      parsedLines += 1;
      const payload = event?.payload ?? {};
      const commandEvent =
        event?.type === 'event_msg' &&
        ['item_started', 'item_updated', 'item_completed'].includes(payload.type) &&
        payload.item?.type === 'CommandExecution';
      if (commandEvent) {
        const identity = commandExecutionIdentity(payload.item);
        if (payload.type === 'item_started') {
          if (!identity) commandProcessStateUnproven = true;
          else {
            if (!identity.itemId && pendingProcesses.has(identity.key)) {
              // Without a stable item ID, repeated use of one OS PID cannot distinguish
              // a duplicate start from a reused PID with a late completion event.
              commandProcessIdentityAmbiguous = true;
            }
            completedCommands.delete(identity.key);
            pendingProcesses.set(identity.key, identity);
          }
          if (latest === 'complete') latest = 'active';
          continue;
        } else if (payload.type === 'item_updated') {
          if (identity && completedCommands.has(identity.key) && hasExplicitCommandCompletion(payload.item)) continue;
          if (!identity) commandProcessStateUnproven = true;
          else {
            completedCommands.delete(identity.key);
            pendingProcesses.set(identity.key, identity);
          }
          continue;
        } else if (hasExplicitCommandCompletion(payload.item)) {
          if (identity) {
            pendingProcesses.delete(identity.key);
            completedCommands.add(identity.key);
          }
          // Compaction can omit an item's start event. A terminal item status
          // plus its exit code recognizes that completion without clearing a
          // different pending item.
          continue;
        } else if (identity) {
          // Updates and malformed completions cannot prove that the process
          // stopped. Keep the item pending so a later terminal event for this
          // same ID can resolve it without allowing an unrelated completion to.
          completedCommands.delete(identity.key);
          pendingProcesses.set(identity.key, identity);
          continue;
        } else {
          commandProcessStateUnproven = true;
          continue;
        }
      }
      if (
        event?.type === 'task_complete' ||
        event?.type === 'turn_complete' ||
        event?.type === 'turn_aborted' ||
        (event?.type === 'event_msg' && ['task_complete', 'turn_complete', 'turn_aborted'].includes(payload.type))
      ) {
        latest = 'complete';
        terminalInvalidated = false;
      } else if (event?.type === 'task_started' || event?.type === 'turn_context') latest = 'active';
      else if (event?.type === 'event_msg') {
        if (payload.type === 'task_started' || payload.type === 'turn_context') latest = 'active';
        else if (
          payload.type === 'user_message' ||
          (payload.type === 'item_completed' && payload.item?.type === 'UserMessage') ||
          (payload.type === 'item_started' && payload.item?.type === 'UserMessage')
        )
          latest = 'active';
        else if (
          latest === 'complete' &&
          ['item_started', 'item_updated', 'item_completed'].includes(payload.type) &&
          payload.item?.type === 'AgentMessage'
        ) {
          latest = 'active';
        } else if (latest === 'complete' && !['token_count', 'thread_settings_applied'].includes(payload.type)) {
          latest = 'unproven';
          terminalInvalidated = true;
        }
      } else if (event?.type === 'response_item') {
        if (payload.role === 'user') latest = 'active';
        else if (
          payload.role === 'assistant' ||
          payload.type === 'function_call' ||
          payload.type === 'custom_tool_call'
        )
          latest = 'active';
        else if (latest === 'complete') {
          latest = 'unproven';
          terminalInvalidated = true;
        }
      } else if (latest === 'complete' && event?.type !== 'token_usage_record') {
        latest = 'unproven';
        terminalInvalidated = true;
      }
    }
  } catch (error) {
    return { status: 'unproven', reason: `rollout JSON is invalid: ${error.message}` };
  }
  if (parsedLines === 0) return { status: 'unproven', reason: 'rollout has no events' };
  if (
    latest !== 'active' &&
    (pendingProcesses.size > 0 || commandProcessStateUnproven || commandProcessIdentityAmbiguous)
  ) {
    return {
      status: 'unproven',
      reason:
        pendingProcesses.size > 0
          ? pendingCommandReason(pendingProcesses)
          : commandProcessIdentityAmbiguous
            ? 'Codex command execution process ID is ambiguous without a stable item ID'
            : 'Codex command execution result could not be parsed safely',
    };
  }
  if (latest === 'complete') return { status: 'complete', reason: null };
  if (latest === 'active')
    return { status: 'active', reason: 'a new task or user/tool event follows the last terminal marker' };
  return {
    status: 'unproven',
    reason: terminalInvalidated
      ? 'an unrecognized event followed the last terminal marker'
      : 'no verified terminal task_complete event',
  };
}

function readTail(path, expectedSnapshot, fstat = fstatSync) {
  const fd = openSync(path, 'r');
  try {
    const initialSnapshot = fstat(fd, { bigint: true });
    if (!sameFileSnapshot(expectedSnapshot, initialSnapshot)) {
      throw new Error('Codex rollout changed before its tail was opened');
    }
    if (initialSnapshot.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Codex rollout is too large to inspect safely');
    }
    let position = Number(initialSnapshot.size);
    let bytesRead = 0;
    let newlineCount = 0;
    const chunks = [];
    while (position > 0 && newlineCount <= TAIL_LINES && bytesRead <= MAX_TAIL_BYTES) {
      const count = Math.min(READ_BLOCK_BYTES, position);
      position -= count;
      const chunk = Buffer.allocUnsafe(count);
      const actual = readSync(fd, chunk, 0, count, position);
      if (actual !== count) throw new Error('Codex rollout changed while its tail was being read');
      chunks.push(chunk);
      bytesRead += count;
      for (let i = 0; i < count; i += 1) if (chunk[i] === 0x0a) newlineCount += 1;
    }
    if (bytesRead > MAX_TAIL_BYTES) throw new Error('Codex rollout tail exceeds the 16 MiB safety limit');
    if (!sameFileSnapshot(initialSnapshot, fstat(fd, { bigint: true }))) {
      throw new Error('Codex rollout changed while its tail was being read');
    }
    return tailText(Buffer.concat(chunks.reverse(), bytesRead));
  } finally {
    closeSync(fd);
  }
}

function tailText(buffer) {
  return buffer.toString('utf8').split(/\r?\n/).slice(-TAIL_LINES).join('\n');
}

/**
 * Read the bounded rollout tail used for lifecycle classification, not a full
 * process audit. A command start can fall outside this window; disposal callers
 * must independently verify the live owner/process overlay and open handles.
 */
export function readCodexRollout(path, codexHome, { decompress = spawnSync, stat = statSync, fstat = fstatSync } = {}) {
  if (!isAbsolute(path)) throw new Error('Codex rollout path is not absolute');
  const root = realpathSync(codexHome);
  // Codex can compact a rollout to `.jsonl.zst` without updating the state index.
  let sourcePath = path;
  try {
    lstatSync(sourcePath);
  } catch (error) {
    if (error?.code !== 'ENOENT' || !sourcePath.endsWith('.jsonl')) throw error;
    sourcePath = `${sourcePath}.zst`;
  }
  const realPath = realpathSync(sourcePath);
  const pathFromRoot = relative(root, realPath);
  if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error('Codex rollout resolves outside the state directory');
  }
  const initialSnapshot = stat(realPath, { bigint: true });
  if (!initialSnapshot.isFile()) throw new Error('Codex rollout is not a regular file');
  path = realPath;
  if (!path.endsWith('.zst')) return readTail(path, initialSnapshot, fstat);
  if (initialSnapshot.size > BigInt(MAX_COMPRESSED_BYTES)) {
    throw new Error('Compressed Codex rollout exceeds the 512 MiB safety limit');
  }

  const result = decompress(
    process.execPath,
    ['-e', CODEX_ZSTD_TAIL_SCRIPT, path, String(MAX_DECOMPRESSED_BYTES), String(MAX_TAIL_BYTES)],
    {
      maxBuffer: MAX_TAIL_BYTES + MAX_DECOMPRESS_STDERR_BYTES,
      timeout: DECOMPRESS_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (result?.error) throw result.error;
  if (result?.status !== 0) {
    const detail = Buffer.isBuffer(result?.stderr) ? result.stderr.toString('utf8').trim().slice(0, 1024) : '';
    throw new Error(`Node zstd decoder could not read the Codex rollout${detail ? `: ${detail}` : ''}`);
  }
  if (!Buffer.isBuffer(result.stdout)) throw new Error('Node zstd decoder did not return rollout bytes');
  if (result.stdout.length > MAX_TAIL_BYTES) throw new Error('Codex rollout tail exceeds the 16 MiB safety limit');
  if (!sameFileSnapshot(initialSnapshot, stat(realPath, { bigint: true }))) {
    throw new Error('Codex rollout changed while it was being decompressed');
  }
  return tailText(result.stdout);
}

function failure(status, chatId, reason, extra = {}) {
  return { status, chatId, reason, family: [], ...extra };
}

/**
 * Inspect the complete transitive Codex family for an exact thread ID.
 * `status: complete` is the only clear transcript-family result, not disposal
 * authorization: callers must separately prove no live process/editor/session
 * remains. Missing DB/schema/rows/edges or transcript evidence is `unproven`;
 * any unfinished member is `active`.
 */
export function inspectCodexFamily(
  chatId,
  {
    dbPath = resolveCodexStateDb().path,
    open = openCodexDatabase,
    read = readCodexRollout,
    resolveRolloutPath = resolveCodexRolloutPath,
    rolloutPathOptions = {},
  } = {}
) {
  if (!isCodexThreadId(chatId)) return failure('not-applicable', chatId, 'Chat trailer is not a Codex UUID');
  if (!dbPath || !existsSync(dbPath))
    return failure('unproven', chatId, 'Codex state database is missing or unavailable');

  let db;
  try {
    db = open(dbPath);
    const backfill = db.prepare('SELECT status FROM backfill_state WHERE id = 1').get();
    if (backfill?.status !== 'complete') {
      return failure('unproven', chatId, `Codex state backfill is ${backfill?.status ?? 'missing'}, not complete`);
    }

    const rows = db.prepare('SELECT id, rollout_path, attached_thread_parent_id FROM threads').all();
    const threads = new Map(rows.map((row) => [row.id, row]));
    const parents = new Map();
    const children = new Map();
    const addEdge = (parentId, childId) => {
      if (!parentId || !childId) return;
      if (!parents.has(childId)) parents.set(childId, new Set());
      if (!children.has(parentId)) children.set(parentId, new Set());
      parents.get(childId).add(parentId);
      children.get(parentId).add(childId);
    };

    for (const row of rows) addEdge(row.attached_thread_parent_id, row.id);
    const edges = db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all();
    for (const edge of edges) addEdge(edge.parent_thread_id, edge.child_thread_id);

    if (!threads.has(chatId))
      return failure('unproven', chatId, 'Chat trailer does not resolve to an indexed Codex thread');

    const ancestors = new Set([chatId]);
    const upQueue = [chatId];
    const missing = new Set();
    while (upQueue.length > 0) {
      const current = upQueue.shift();
      for (const parent of parents.get(current) ?? []) {
        if (!threads.has(parent)) missing.add(parent);
        else if (!ancestors.has(parent)) {
          ancestors.add(parent);
          upQueue.push(parent);
        }
      }
    }

    const familyIds = new Set(ancestors);
    const downQueue = [...ancestors];
    while (downQueue.length > 0) {
      const current = downQueue.shift();
      for (const child of children.get(current) ?? []) {
        if (!threads.has(child)) missing.add(child);
        else if (!familyIds.has(child)) {
          familyIds.add(child);
          downQueue.push(child);
        }
      }
    }
    if (missing.size > 0) {
      return failure('unproven', chatId, `Codex family references missing thread rows: ${[...missing].join(', ')}`);
    }

    const roots = [...familyIds].filter((id) => (parents.get(id)?.size ?? 0) === 0);
    if (roots.length !== 1)
      return failure('unproven', chatId, `Codex family has ${roots.length} roots; expected exactly one`);

    const family = [];
    for (const id of familyIds) {
      const row = threads.get(id);
      if (typeof row.rollout_path !== 'string' || row.rollout_path.length === 0) {
        family.push({ id, status: 'unproven', reason: 'Codex thread has no rollout path' });
        continue;
      }
      let transcript;
      try {
        const rolloutPath = resolveRolloutPath(row.rollout_path, dirname(dbPath), rolloutPathOptions);
        transcript = read(rolloutPath, dirname(dbPath));
      } catch (error) {
        family.push({ id, status: 'unproven', reason: error.message });
        continue;
      }
      const state = codexRolloutState(transcript);
      family.push({ id, status: state.status, reason: state.reason });
    }

    const active = family.filter((member) => member.status === 'active');
    const unproven = family.filter((member) => member.status === 'unproven');
    if (active.length > 0) {
      return {
        status: 'active',
        chatId,
        rootThreadId: roots[0],
        reason: 'Codex family has unfinished thread activity',
        family,
      };
    }
    if (unproven.length > 0) {
      return {
        status: 'unproven',
        chatId,
        rootThreadId: roots[0],
        reason: 'Codex family completion could not be verified',
        family,
      };
    }
    return { status: 'complete', chatId, rootThreadId: roots[0], reason: null, family };
  } catch (error) {
    return failure('unproven', chatId, `Codex state could not be read: ${error.message}`);
  } finally {
    try {
      db?.close();
    } catch {
      // The read-only evidence is already assembled; close errors cannot change it.
    }
  }
}

/** Read exact UUID Chat trailers from a commit and resolve their Codex families. */
export function inspectCodexChatTrailers(cwd, tip, { run = defaultRun, inspect = inspectCodexFamily } = {}) {
  let output;
  try {
    output = run(cwd, ['show', '-s', '--format=%(trailers:key=Chat,valueonly)', tip]).stdout ?? '';
  } catch (error) {
    return failure('unproven', null, `Chat trailer could not be read from ${tip}: ${error.message}`);
  }
  const ids = [
    ...new Set(
      output
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(isCodexThreadId)
    ),
  ];
  if (ids.length === 0) return { status: 'not-applicable', chatIds: [], family: [], reason: null };
  const families = ids.map((id) => inspect(id));
  const active = families.some((item) => item.status === 'active');
  const unproven = families.some((item) => item.status === 'unproven');
  const status = active ? 'active' : unproven ? 'unproven' : 'complete';
  return {
    status,
    chatIds: ids,
    family: families,
    reason: active
      ? 'one or more Codex families are unfinished'
      : unproven
        ? 'one or more Codex families are unverified'
        : null,
  };
}

function defaultRun(cwd, args) {
  return {
    stdout: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  };
}
