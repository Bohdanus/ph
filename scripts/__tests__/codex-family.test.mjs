import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import {
  codexRolloutState,
  inspectCodexChatTrailers,
  inspectCodexFamily,
  isCodexThreadId,
  openWslCodexDatabase,
  readCodexRollout,
  resolveCodexRolloutPath,
  resolveCodexStateDb,
} from '../lib/worktree-inventory/codex-family.mjs';

const ROOT = '01a18993-03cd-7e00-9188-f51dcff8532d';
const CHILD = '01a1da70-92f4-7dc3-b339-b92d27b14506';
const GRANDCHILD = '01a1da41-4435-7a02-bf0f-f8de1deb0449';
const SIBLING = '01a1da41-3386-7561-bd2d-d8cb4e6983a3';
const tempDirs = [];

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), 'codex-family-test-'));
  tempDirs.push(path);
  return path;
}

function completeRollout() {
  return [
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage' } } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'token_count' } },
  ]
    .map((event) => JSON.stringify(event))
    .join('\n');
}

function createCodexDb(directory, { backfill = 'complete' } = {}) {
  const path = join(directory, 'state_5.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE backfill_state (id INTEGER PRIMARY KEY, status TEXT NOT NULL);
    INSERT INTO backfill_state VALUES (1, '${backfill}');
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      attached_thread_parent_id TEXT
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL PRIMARY KEY,
      status TEXT NOT NULL
    );
  `);
  return { path, db };
}

function addThread(db, directory, id, { parent = null, text = completeRollout() } = {}) {
  const rollout = join(directory, `${id}.jsonl`);
  writeFileSync(rollout, text);
  db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(id, rollout, null);
  if (parent) db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run(parent, id, 'open');
  return rollout;
}

afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Codex Chat trailer ownership', () => {
  it('recognizes exact UUID thread IDs but leaves Kilo session trailers to the Kilo reader', () => {
    expect(isCodexThreadId(ROOT)).toBe(true);
    expect(isCodexThreadId('session:ses_e336c34a7ffeog4ekkAuKQy102')).toBe(false);
    expect(
      inspectCodexChatTrailers('/repo', 'abc123', {
        run: () => ({ stdout: 'session:ses_e336c34a7ffeog4ekkAuKQy102\n' }),
      }).status
    ).toBe('not-applicable');
  });

  it('maps Windows-absolute Codex rollout paths through WSL and fails closed elsewhere', () => {
    const windowsPath = '\\\\?\\C:\\Users\\2025\\.codex\\sessions\\rollout.jsonl';
    const mappedPath = '/mnt/c/Users/2025/.codex/sessions/rollout.jsonl';
    let receivedPath = null;

    expect(
      resolveCodexRolloutPath(windowsPath, '/mnt/c/Users/2025/.codex', {
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        convertWindowsPath: (value) => {
          receivedPath = value;
          return mappedPath;
        },
      })
    ).toBe(mappedPath);
    expect(receivedPath).toBe(windowsPath);
    expect(
      resolveCodexRolloutPath(windowsPath, '/mnt/c/Users/2025/.codex', {
        platform: 'win32',
        env: {},
      })
    ).toBe(windowsPath);
    expect(() =>
      resolveCodexRolloutPath(windowsPath, '/mnt/c/Users/2025/.codex', { platform: 'linux', env: {} })
    ).toThrow('Windows-absolute Codex rollout paths require WSL');
    expect(resolveCodexRolloutPath('sessions/rollout.jsonl', '/mnt/c/Users/2025/.codex')).toBe(
      resolve('/mnt/c/Users/2025/.codex', 'sessions/rollout.jsonl')
    );
  });

  it('reads Windows Codex rollout records through the WSL mount and retains root containment', () => {
    const directory = tempDir();
    const mappedDirectory = join(directory, 'sessions');
    mkdirSync(mappedDirectory);
    const mappedRollout = join(mappedDirectory, ROOT + '.jsonl');
    writeFileSync(mappedRollout, completeRollout());
    const windowsRollout = '\\\\?\\C:\\Users\\2025\\.codex\\sessions\\' + ROOT + '.jsonl';
    const { path, db } = createCodexDb(directory);
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, windowsRollout, null);
    db.close();

    const result = inspectCodexFamily(ROOT, {
      dbPath: path,
      rolloutPathOptions: {
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        convertWindowsPath: (value) => {
          expect(value).toBe(windowsRollout);
          return mappedRollout;
        },
      },
    });
    expect(result.status).toBe('complete');
    expect(result.family).toContainEqual(expect.objectContaining({ id: ROOT, status: 'complete' }));
  });

  it('reads a mounted WSL Codex database through a read-only Windows Python snapshot', () => {
    const snapshot = {
      backfill: { status: 'complete' },
      threads: [{ id: ROOT, rollout_path: '/mnt/c/Users/2025/.codex/root.jsonl', attached_thread_parent_id: null }],
      edges: [],
    };
    let invocation;
    const db = openWslCodexDatabase('/mnt/c/Users/2025/.codex/state_5.sqlite', {
      wslPathToWindows: (value) => {
        expect(value).toBe('/mnt/c/Users/2025/.codex/state_5.sqlite');
        return 'C:\\Users\\2025\\.codex\\state_5.sqlite';
      },
      windowsPathToWsl: (value) => {
        expect(value).toBe('C:\\Windows\\System32\\cmd.exe');
        return '/mnt/c/Windows/System32/cmd.exe';
      },
      run: (command, args, options) => {
        invocation = { command, args, options };
        return { status: 0, stdout: JSON.stringify(snapshot), stderr: '' };
      },
    });

    expect(invocation.command).toBe('/mnt/c/Windows/System32/cmd.exe');
    expect(invocation.args.slice(0, 4)).toMatchObject(['/c', 'python', '-c', expect.any(String)]);
    expect(invocation.args[4]).toBe(Buffer.from('C:\\Users\\2025\\.codex\\state_5.sqlite').toString('base64'));
    expect(invocation.args[3]).toContain('mode=ro');
    expect(invocation.args[3]).toContain('query_only = ON');
    expect(invocation.args[4]).not.toContain('C:\\Users\\2025');
    expect(invocation.options).toMatchObject({ encoding: 'utf8', timeout: 25_000 });
    expect(db.prepare('SELECT status FROM backfill_state WHERE id = 1').get()).toEqual({ status: 'complete' });
    expect(db.prepare('SELECT id, rollout_path, attached_thread_parent_id FROM threads').all()).toEqual(
      snapshot.threads
    );
    expect(db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all()).toEqual(
      snapshot.edges
    );
    expect(() => db.prepare('DELETE FROM threads')).toThrow('unsupported query');
  });

  it('reads Chat trailers from the exact tip without relying on the thread git branch', () => {
    const result = inspectCodexChatTrailers('/repo', 'tip-sha', {
      run: (_cwd, args) => {
        expect(args).toEqual(['show', '-s', '--format=%(trailers:key=Chat,valueonly)', 'tip-sha']);
        return { stdout: `${ROOT}\n` };
      },
      inspect: (id) => ({ status: 'active', chatId: id, rootThreadId: id, family: [] }),
    });
    expect(result).toMatchObject({ status: 'active', chatIds: [ROOT] });
  });

  it('walks ancestors, siblings, children, and grandchildren and ignores stale open edge status', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    addThread(db, directory, ROOT);
    addThread(db, directory, CHILD, { parent: ROOT });
    addThread(db, directory, SIBLING, { parent: ROOT });
    addThread(db, directory, GRANDCHILD, { parent: CHILD });
    db.close();

    const result = inspectCodexFamily(CHILD, { dbPath: path });
    expect(result.status).toBe('complete');
    expect(result.rootThreadId).toBe(ROOT);
    expect(result.family.map((entry) => entry.id).sort()).toEqual([GRANDCHILD, ROOT, CHILD, SIBLING].sort());
  });

  it('counts a new root user turn after an older task_complete as active', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    const resumed = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied' } },
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'turn_context', payload: {} },
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage' } } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    addThread(db, directory, ROOT, { text: resumed });
    db.close();

    const result = inspectCodexFamily(ROOT, { dbPath: path });
    expect(result.status).toBe('active');
    expect(result.family).toContainEqual(expect.objectContaining({ id: ROOT, status: 'active' }));
  });

  it('blocks when a family member starts work without a terminal completion', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    addThread(db, directory, ROOT);
    addThread(db, directory, CHILD, {
      parent: ROOT,
      text: JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
    });
    db.close();

    const result = inspectCodexFamily(ROOT, { dbPath: path });
    expect(result.status).toBe('active');
    expect(result.family).toContainEqual(expect.objectContaining({ id: CHILD, status: 'active' }));
  });

  it('fails closed for missing thread rows, rollout files, malformed JSON, and incomplete backfill', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    addThread(db, directory, ROOT);
    db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run(ROOT, CHILD, 'open');
    db.close();
    expect(inspectCodexFamily(ROOT, { dbPath: path }).status).toBe('unproven');

    const missing = tempDir();
    const missingDb = createCodexDb(missing);
    missingDb.db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, join(missing, 'missing.jsonl'), null);
    missingDb.db.close();
    expect(inspectCodexFamily(ROOT, { dbPath: missingDb.path }).status).toBe('unproven');

    const malformed = tempDir();
    const malformedDb = createCodexDb(malformed);
    addThread(malformedDb.db, malformed, ROOT, { text: '{bad json' });
    malformedDb.db.close();
    expect(inspectCodexFamily(ROOT, { dbPath: malformedDb.path }).status).toBe('unproven');

    const pending = tempDir();
    const pendingDb = createCodexDb(pending, { backfill: 'running' });
    addThread(pendingDb.db, pending, ROOT);
    pendingDb.db.close();
    expect(inspectCodexFamily(ROOT, { dbPath: pendingDb.path }).status).toBe('unproven');
  });

  it('fails closed when the exact trailer ID is absent from the indexed Codex store', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    db.close();
    expect(inspectCodexFamily(ROOT, { dbPath: path })).toMatchObject({ status: 'unproven', chatId: ROOT });
  });

  it('rejects relative rollout paths that escape the Codex state directory', () => {
    const directory = tempDir();
    const external = tempDir();
    const externalRollout = join(external, ROOT + '.jsonl');
    writeFileSync(externalRollout, completeRollout());
    const { path, db } = createCodexDb(directory);
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, relative(directory, externalRollout), null);
    db.close();

    expect(inspectCodexFamily(ROOT, { dbPath: path })).toMatchObject({
      status: 'unproven',
      family: [
        expect.objectContaining({
          status: 'unproven',
          reason: expect.stringContaining('outside the state directory'),
        }),
      ],
    });
  });

  it('rejects WSL-mapped Windows rollout paths outside the Codex state directory', () => {
    const directory = tempDir();
    const external = tempDir();
    const externalRollout = join(external, ROOT + '.jsonl');
    writeFileSync(externalRollout, completeRollout());
    const windowsRollout = 'C:\\Users\\2025\\.codex\\sessions\\rollout.jsonl';
    const { path, db } = createCodexDb(directory);
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, windowsRollout, null);
    db.close();

    expect(
      inspectCodexFamily(ROOT, {
        dbPath: path,
        rolloutPathOptions: {
          platform: 'linux',
          env: { WSL_DISTRO_NAME: 'Ubuntu' },
          convertWindowsPath: (value) => {
            expect(value).toBe(windowsRollout);
            return externalRollout;
          },
        },
      })
    ).toMatchObject({
      status: 'unproven',
      family: [
        expect.objectContaining({
          status: 'unproven',
          reason: expect.stringContaining('outside the state directory'),
        }),
      ],
    });
  });

  it('refuses rollout symlinks that resolve outside the Codex state directory', () => {
    const directory = tempDir();
    const external = tempDir();
    const { path, db } = createCodexDb(directory);
    const externalRollout = join(external, `${ROOT}.jsonl`);
    const linkedDirectory = join(directory, 'external-rollouts');
    const linkedRollout = join(linkedDirectory, `${ROOT}.jsonl`);
    writeFileSync(externalRollout, completeRollout());
    symlinkSync(external, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, linkedRollout, null);
    db.close();

    expect(inspectCodexFamily(ROOT, { dbPath: path })).toMatchObject({
      status: 'unproven',
      family: [
        expect.objectContaining({ status: 'unproven', reason: expect.stringContaining('outside the state directory') }),
      ],
    });
  });

  it('reads a compressed sibling when the indexed uncompressed rollout has been compacted', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    const indexedRollout = join(directory, `${ROOT}.jsonl`);
    const compressedRollout = `${indexedRollout}.zst`;
    writeFileSync(compressedRollout, zstdCompressSync(Buffer.from(completeRollout())));
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, indexedRollout, null);
    db.close();

    expect(inspectCodexFamily(ROOT, { dbPath: path }).status).toBe('complete');
  });

  it('keeps compressed-sibling fallback inside the Codex state directory', () => {
    const directory = tempDir();
    const external = tempDir();
    const { path, db } = createCodexDb(directory);
    const externalRollout = join(external, `${ROOT}.jsonl.zst`);
    const linkedDirectory = join(directory, 'external-rollouts');
    const indexedRollout = join(linkedDirectory, `${ROOT}.jsonl`);
    writeFileSync(externalRollout, 'compressed fixture');
    symlinkSync(external, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, indexedRollout, null);
    db.close();

    expect(inspectCodexFamily(ROOT, { dbPath: path })).toMatchObject({
      status: 'unproven',
      family: [
        expect.objectContaining({ status: 'unproven', reason: expect.stringContaining('outside the state directory') }),
      ],
    });
  });

  it('treats an uncompressed rollout that changes during its tail read as unproven', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    const rollout = addThread(db, directory, ROOT);
    db.close();
    const initial = statSync(rollout, { bigint: true });
    let calls = 0;
    const result = inspectCodexFamily(ROOT, {
      dbPath: path,
      read: (rolloutPath, codexHome) =>
        readCodexRollout(rolloutPath, codexHome, {
          fstat: () => {
            calls += 1;
            return calls === 1 ? initial : { ...initial, size: initial.size + 1n };
          },
        }),
    });
    expect(result.status).toBe('unproven');
    expect(result.family[0].reason).toContain('changed while its tail was being read');
  });

  it('rejects compressed input above the size limit before starting the decoder', () => {
    const directory = tempDir();
    const rollout = join(directory, ROOT + '.jsonl.zst');
    writeFileSync(rollout, 'compressed fixture');
    let decoderStarted = false;

    expect(() =>
      readCodexRollout(rollout, directory, {
        stat: () => ({ size: 512n * 1024n * 1024n + 1n, isFile: () => true }),
        decompress: () => {
          decoderStarted = true;
          return { status: 0, stdout: Buffer.from(completeRollout()) };
        },
      })
    ).toThrow('Compressed Codex rollout exceeds the 512 MiB safety limit');
    expect(decoderStarted).toBe(false);
  });

  it('caps compressed rollout output and treats decompression overflow as unproven', () => {
    const directory = tempDir();
    const { path, db } = createCodexDb(directory);
    const rollout = join(directory, `${ROOT}.jsonl.zst`);
    writeFileSync(rollout, 'compressed fixture');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(ROOT, rollout, null);
    db.close();

    const decompress = (command, args, options) => {
      expect(command).toBe(process.execPath);
      expect(args[0]).toBe('-e');
      expect(args[1]).toContain('createZstdDecompress');
      expect(args[2]).toMatch(new RegExp(`${ROOT}\\.jsonl\\.zst$`));
      expect(args[3]).toBe(String(4 * 1024 * 1024 * 1024));
      expect(args[4]).toBe(String(16 * 1024 * 1024));
      expect(options).toMatchObject({
        maxBuffer: 16 * 1024 * 1024 + 64 * 1024,
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout: Buffer.from(completeRollout()) };
    };
    const complete = inspectCodexFamily(ROOT, {
      dbPath: path,
      read: (rolloutPath, codexHome) => readCodexRollout(rolloutPath, codexHome, { decompress }),
    });
    expect(complete.status).toBe('complete');

    const changesDuringRead = () =>
      readCodexRollout(rollout, directory, {
        decompress: () => {
          appendFileSync(rollout, 'changed');
          return { status: 0, stdout: Buffer.from(completeRollout()) };
        },
      });
    expect(changesDuringRead).toThrow('Codex rollout changed while it was being decompressed');

    const overflow = inspectCodexFamily(ROOT, {
      dbPath: path,
      read: (rolloutPath, codexHome) =>
        readCodexRollout(rolloutPath, codexHome, {
          decompress: () => ({
            error: Object.assign(new Error('spawn output buffer exceeded'), { code: 'ENOBUFS' }),
            status: null,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
          }),
        }),
    });
    expect(overflow.status).toBe('unproven');
  });

  it('chooses the most recently updated Codex state database in CODEX_HOME', () => {
    const directory = tempDir();
    mkdirSync(join(directory, 'sessions'));
    writeFileSync(join(directory, 'state_3.sqlite'), '');
    writeFileSync(join(directory, 'state_12.sqlite'), '');
    expect(
      resolveCodexStateDb({
        env: { CODEX_HOME: directory },
        home: '/unused',
        stat: (path) => ({ isFile: () => true, mtimeMs: path.endsWith('state_3.sqlite') ? 20 : 10 }),
      })
    ).toEqual({
      path: join(directory, 'state_3.sqlite'),
      error: null,
    });
  });
});

describe('codexRolloutState', () => {
  it('requires a task_complete after the newest start and user event', () => {
    expect(codexRolloutState(completeRollout()).status).toBe('complete');
    expect(codexRolloutState(JSON.stringify({ type: 'event_msg', payload: { type: 'turn_complete' } })).status).toBe(
      'complete'
    );
    expect(codexRolloutState(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } })).status).toBe(
      'active'
    );
    const resumed = `${completeRollout()}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage' } } })}`;
    expect(codexRolloutState(resumed).status).toBe('active');
  });

  it('accepts an explicit turn abort as terminal and reopens on later user activity', () => {
    const aborted = JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } });
    expect(codexRolloutState(aborted)).toMatchObject({ status: 'complete', reason: null });
    expect(codexRolloutState(JSON.stringify({ type: 'turn_aborted', reason: 'interrupted' }))).toMatchObject({
      status: 'complete',
      reason: null,
    });
    expect(
      codexRolloutState(`${aborted}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message' } })}`)
        .status
    ).toBe('active');
  });

  it('keeps post-terminal assistant work active, including an unfinished AgentMessage', () => {
    const afterTaskComplete = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'event_msg', payload: { type: 'item_started', item: { type: 'AgentMessage' } } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const updatedAfterTaskComplete = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'event_msg', payload: { type: 'item_updated', item: { type: 'AgentMessage' } } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const assistantResponse = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'response_item', payload: { role: 'assistant', type: 'message' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const assistantResponseWithoutType = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'response_item', payload: { role: 'assistant' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    expect(codexRolloutState(afterTaskComplete).status).toBe('active');
    expect(codexRolloutState(updatedAfterTaskComplete).status).toBe('active');
    expect(codexRolloutState(assistantResponse).status).toBe('active');
    expect(codexRolloutState(assistantResponseWithoutType).status).toBe('active');
  });

  it('fails closed when an unrecognized event follows the terminal marker', () => {
    const terminal = { type: 'event_msg', payload: { type: 'task_complete' } };
    for (const unknown of [
      { type: 'future_rollout_event', payload: {} },
      { type: 'event_msg', payload: { type: 'future_event' } },
      { type: 'response_item', payload: { type: 'future_item' } },
    ]) {
      const text = [terminal, unknown].map((event) => JSON.stringify(event)).join('\n');
      expect(codexRolloutState(text)).toMatchObject({
        status: 'unproven',
        reason: 'an unrecognized event followed the last terminal marker',
      });
    }
  });

  it('keeps known Codex bookkeeping after completion from reopening the task', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'event_msg', payload: { type: 'token_count' } },
      { type: 'event_msg', payload: { type: 'thread_settings_applied' } },
      { type: 'token_usage_record', payload: {} },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    expect(codexRolloutState(text).status).toBe('complete');
  });

  it('keeps a terminal chat unproven while a native CommandExecution has no completion event', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15435' } },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for process(es): 15435',
    });
  });

  it('keeps an aborted turn unproven while a native CommandExecution remains outstanding', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15435' } },
      },
      { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for process(es): 15435',
    });
  });

  it('accepts a matching late native command completion without reopening the terminal chat', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15435' } },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', process_id: '15435', status: 'completed', exit_code: 0 },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({ status: 'complete', reason: null });
  });

  it('uses the stable command item ID when process IDs are absent or reused', () => {
    const matchingWithoutProcessId = [
      { type: 'event_msg', payload: { type: 'item_started', item: { type: 'CommandExecution', id: 'call-1' } } },
      { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', id: 'call-1', status: 'failed', exit_code: -1 },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    expect(codexRolloutState(matchingWithoutProcessId)).toMatchObject({ status: 'complete', reason: null });

    const reusedProcessId = [
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', id: 'call-current', process_id: '15435' } },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'call-stale',
            process_id: '15435',
            status: 'completed',
            exit_code: 0,
          },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    expect(codexRolloutState(reusedProcessId)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for execution(s): item call-current (process 15435)',
    });
  });

  it('fails closed when duplicate command starts share a process ID without stable item IDs', () => {
    const text = [
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15435' } },
      },
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15435' } },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', process_id: '15435', status: 'completed', exit_code: 0 },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution process ID is ambiguous without a stable item ID',
    });
  });

  it('recognizes a terminal command completion when its start was omitted by compaction', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'call-omitted-start',
            process_id: '15435',
            status: 'completed',
            exit_code: 0,
          },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({ status: 'complete', reason: null });
  });

  it('accepts a declined command item as terminal without an exit code', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'item_started', item: { type: 'CommandExecution', id: 'call-declined' } } },
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', id: 'call-declined', status: 'declined' },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({ status: 'complete', reason: null });
  });

  it('keeps completion unproven while any of multiple native commands remains outstanding', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15435' } },
      },
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15436' } },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', process_id: '15435', status: 'failed', exit_code: 1 },
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for process(es): 15436',
    });
  });

  it('accepts a completed native process event that precedes the terminal task marker', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'event_msg',
        payload: { type: 'item_started', item: { type: 'CommandExecution', process_id: '15435' } },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', process_id: '15435', status: 'completed', exit_code: 0 },
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({ status: 'complete', reason: null });
  });

  it('does not clear a matched pending command without an explicit terminal result', () => {
    const text = [
      {
        type: 'event_msg',
        payload: {
          type: 'item_started',
          item: { type: 'CommandExecution', id: 'call-current', process_id: '15435' },
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', id: 'call-current', process_id: '15435', status: 'inProgress' },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for execution(s): item call-current (process 15435)',
    });
  });

  it('keeps an item update pending until the command reaches terminal completion', () => {
    const text = [
      {
        type: 'event_msg',
        payload: {
          type: 'item_started',
          item: { type: 'CommandExecution', id: 'call-current', process_id: '15435', status: 'in_progress' },
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_updated',
          item: { type: 'CommandExecution', id: 'call-current', process_id: '15435', status: 'in_progress' },
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: 'call-current',
            process_id: '15435',
            status: 'completed',
            exit_code: 0,
          },
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({ status: 'complete', reason: null });
  });

  it('ignores a terminal update only after a completion event and keeps other updates blocking', () => {
    const completionThenUpdate = [
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', id: 'call-finished', status: 'completed', exit_code: 0 },
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_updated',
          item: { type: 'CommandExecution', id: 'call-finished', status: 'completed', exit_code: 0 },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    expect(codexRolloutState(completionThenUpdate)).toMatchObject({ status: 'complete', reason: null });

    const orphanTerminalUpdate = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_updated',
          item: { type: 'CommandExecution', id: 'call-unseen', status: 'completed', exit_code: 0 },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    expect(codexRolloutState(orphanTerminalUpdate)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for execution(s): item call-unseen',
    });

    const runningUpdate = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_updated',
          item: { type: 'CommandExecution', id: 'call-running', process_id: '15435', status: 'in_progress' },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    expect(codexRolloutState(runningUpdate)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for execution(s): item call-running (process 15435)',
    });
  });

  it('fails closed when a native command lifecycle event has no valid process ID', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'event_msg', payload: { type: 'item_started', item: { type: 'CommandExecution' } } },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution result could not be parsed safely',
    });
  });

  it('treats nested tool session metadata as opaque rather than native command liveness', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          output: [
            {
              type: 'input_text',
              text:
                'Script completed\nOutput:\n' + JSON.stringify({ chunk_id: 'chunk-1', session_id: 15435, output: '' }),
            },
            { type: 'input_text', text: 'Nested metadata: {"session_id":"15436"}; incomplete session_id: ' },
          ],
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({ status: 'complete', reason: null });
  });

  it('does not treat an unmatched command completion as recognized bookkeeping', () => {
    const text = [
      { type: 'event_msg', payload: { type: 'task_complete' } },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', process_id: 'untracked-process', status: 'completed' },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');

    expect(codexRolloutState(text)).toMatchObject({
      status: 'unproven',
      reason: 'Codex command execution completion is unverified for process(es): untracked-process',
    });
  });
});
