import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { openDb, find, countUnreadableParts, lookup } from '../find-session-id.mjs';

const SCRIPT = resolve(import.meta.dirname ?? 'scripts/__tests__', '..', 'find-session-id.mjs');
// The command tests start the script as a child process, so a test costs a process start, not a computation.
vi.setConfig({ testTimeout: 30_000 });

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function createDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT,
      title TEXT,
      tokens_input INTEGER DEFAULT 0,
      tokens_output INTEGER DEFAULT 0,
      time_created INTEGER,
      time_updated INTEGER,
      time_archived INTEGER
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL,
      FOREIGN KEY (message_id) REFERENCES message(id)
    );
  `);
  return db;
}

function addSession(db, id, { parentId = null, at = NOW - 1 * DAY } = {}) {
  db.prepare(
    `INSERT INTO session (id, parent_id, directory, title, tokens_input, tokens_output,
                            time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, 0, 0, ?, ?, NULL)`
  ).run(id, parentId, `/repo/${id}`, id, at, at);
}

function addMessage(db, id, sessionId, { at = NOW - 1 * DAY } = {}) {
  db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
    id,
    sessionId,
    at,
    at,
    JSON.stringify({ type: 'text', role: 'user', text: '' })
  );
}

function addPart(db, id, messageId, sessionId, data, { at = NOW - 1 * DAY } = {}) {
  db.prepare(
    'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, messageId, sessionId, at, at, JSON.stringify(data));
}

function withTransaction(db, insertFixtures) {
  db.exec('BEGIN');
  try {
    insertFixtures();
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw error;
  }
}

describe('find-session-id', () => {
  describe('openDb', () => {
    it('returns a read-only database for an existing path', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE session (id TEXT)');
      db.close();

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      expect(() => {
        opened.exec('CREATE TABLE fail (x TEXT)');
      }).toThrow();

      opened.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('returns null for a non-existent path', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const missingPath = join(dir, 'does-not-exist.db');
      expect(openDb(missingPath)).toBeNull();
      rmSync(dir, { recursive: true, force: true });
    });

    it('returns null for a directory path', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      expect(openDb(dir)).toBeNull();
      rmSync(dir, { recursive: true, force: true });
    });
  });

  describe('find with phrase', () => {
    it('returns sessions whose text parts contain the phrase', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      withTransaction(db, () => {
        addSession(db, 'ses_aaa', { at: NOW - 2 * DAY });
        const msg = 'msg-aaa';
        addMessage(db, msg, 'ses_aaa', { at: NOW - 2 * DAY });
        addPart(db, 'part-aaa-1', msg, 'ses_aaa', { type: 'text', text: 'implement the review feature' });

        addSession(db, 'ses_bbb', { at: NOW - 1 * DAY });
        const msg2 = 'msg-bbb';
        addMessage(db, msg2, 'ses_bbb', { at: NOW - 1 * DAY });
        addPart(db, 'part-bbb-1', msg2, 'ses_bbb', { type: 'text', text: 'fix the LAND worktree bug' });
      });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'review');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_aaa');

      const results2 = find(opened, 'worktree');
      expect(results2.length).toBe(1);
      expect(results2[0].id).toBe('ses_bbb');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('returns multiple matches up to a limit of 5, most recent first', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      withTransaction(db, () => {
        for (let i = 0; i < 7; i++) {
          const id = `ses_${String(i).padStart(3, '0')}`;
          addSession(db, id, { at: NOW - (7 - i) * DAY });
          const msgId = `msg-${i}`;
          addMessage(db, msgId, id, { at: NOW - (7 - i) * DAY });
          addPart(db, `part-${i}`, msgId, id, { type: 'text', text: 'shared phrase here' });
        }
      });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'shared phrase');
      expect(results.length).toBe(5);
      expect(results[0].id).toBe('ses_006');
      expect(results[4].id).toBe('ses_002');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('is case-insensitive', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_test', { at: NOW - 1 * DAY });
      const msgId = 'msg-test';
      addMessage(db, msgId, 'ses_test', { at: NOW - 1 * DAY });
      addPart(db, 'part-1', msgId, 'ses_test', { type: 'text', text: 'Implement Review Feature' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'IMPLEMENT review');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_test');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('does not match non-text parts', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_text', { at: NOW - 1 * DAY });
      const msgId = 'msg-text';
      addMessage(db, msgId, 'ses_text', { at: NOW - 1 * DAY });
      addPart(db, 'part-tool', msgId, 'ses_text', { type: 'tool', text: 'review data' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'review');
      expect(results.length).toBe(0);

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('escapes LIKE wildcards in the phrase', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_underscore', { at: NOW - 1 * DAY });
      const msgId = 'msg-us';
      addMessage(db, msgId, 'ses_underscore', { at: NOW - 1 * DAY });
      addPart(db, 'part-1', msgId, 'ses_underscore', { type: 'text', text: 'find _ exact _ patterns' });

      addSession(db, 'ses_other', { at: NOW - 2 * DAY });
      const msgId2 = 'msg-other';
      addMessage(db, msgId2, 'ses_other', { at: NOW - 2 * DAY });
      addPart(db, 'part-2', msgId2, 'ses_other', { type: 'text', text: 'findXexactX patterns' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'find _ exact');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_underscore');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('does not return subagent sessions (children)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_parent', { parentId: null, at: NOW - 1 * DAY });
      const msgParent = 'msg-parent';
      addMessage(db, msgParent, 'ses_parent', { at: NOW - 1 * DAY });
      addPart(db, 'part-parent', msgParent, 'ses_parent', { type: 'text', text: 'matching phrase' });

      addSession(db, 'ses_child', { parentId: 'ses_parent', at: NOW - 1 * DAY });
      const msgChild = 'msg-child';
      addMessage(db, msgChild, 'ses_child', { at: NOW - 1 * DAY });
      addPart(db, 'part-child', msgChild, 'ses_child', { type: 'text', text: 'matching phrase' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'matching phrase');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_parent');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('returns empty array when no sessions match', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_a', { at: NOW - 1 * DAY });
      const msgId = 'msg-a';
      addMessage(db, msgId, 'ses_a', { at: NOW - 1 * DAY });
      addPart(db, 'part-a', msgId, 'ses_a', { type: 'text', text: 'unrelated content' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'nonexistent phrase');
      expect(results.length).toBe(0);

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('handles phrases containing percent signs', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_pct', { at: NOW - 1 * DAY });
      const msgId = 'msg-pct';
      addMessage(db, msgId, 'ses_pct', { at: NOW - 1 * DAY });
      addPart(db, 'part-1', msgId, 'ses_pct', { type: 'text', text: '100% done matching' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, '100% done');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_pct');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('handles phrases containing backslash', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_back', { at: NOW - 1 * DAY });
      const msgId = 'msg-back';
      addMessage(db, msgId, 'ses_back', { at: NOW - 1 * DAY });
      addPart(db, 'part-1', msgId, 'ses_back', { type: 'text', text: 'path\\to\\file' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'path\\to\\file');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_back');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('excludes sessions older than the sinceMs cutoff', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_old', { at: NOW - 10 * DAY });
      const msgOld = 'msg-old';
      addMessage(db, msgOld, 'ses_old', { at: NOW - 10 * DAY });
      addPart(db, 'part-old', msgOld, 'ses_old', { type: 'text', text: 'matching phrase here' });

      addSession(db, 'ses_recent', { at: NOW - 1 * DAY });
      const msgRecent = 'msg-recent';
      addMessage(db, msgRecent, 'ses_recent', { at: NOW - 1 * DAY });
      addPart(db, 'part-recent', msgRecent, 'ses_recent', { type: 'text', text: 'matching phrase here' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const cutoff = NOW - 7 * DAY;
      const results = find(opened, 'matching phrase', cutoff);
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_recent');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('includes sessions at exactly the sinceMs boundary (>= is inclusive)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_boundary', { at: NOW - 7 * DAY });
      const msgBound = 'msg-bound';
      addMessage(db, msgBound, 'ses_boundary', { at: NOW - 7 * DAY });
      addPart(db, 'part-bound', msgBound, 'ses_boundary', { type: 'text', text: 'matching phrase here' });

      addSession(db, 'ses_recent', { at: NOW - 1 * DAY });
      const msgRecent = 'msg-recent';
      addMessage(db, msgRecent, 'ses_recent', { at: NOW - 1 * DAY });
      addPart(db, 'part-recent', msgRecent, 'ses_recent', { type: 'text', text: 'matching phrase here' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const cutoff = NOW - 7 * DAY;
      const results = find(opened, 'matching phrase', cutoff);
      expect(results.length).toBe(2);
      expect(results[0].id).toBe('ses_recent');
      expect(results[1].id).toBe('ses_boundary');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('includes all sessions when sinceMs is 0', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_old', { at: NOW - 30 * DAY });
      const msgOld = 'msg-old';
      addMessage(db, msgOld, 'ses_old', { at: NOW - 30 * DAY });
      addPart(db, 'part-old', msgOld, 'ses_old', { type: 'text', text: 'matching phrase here' });

      addSession(db, 'ses_recent', { at: NOW - 1 * DAY });
      const msgRecent = 'msg-recent';
      addMessage(db, msgRecent, 'ses_recent', { at: NOW - 1 * DAY });
      addPart(db, 'part-recent', msgRecent, 'ses_recent', { type: 'text', text: 'matching phrase here' });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, 'matching phrase', 0);
      expect(results.length).toBe(2);
      expect(results[0].id).toBe('ses_recent');
      expect(results[1].id).toBe('ses_old');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  });

  describe('find without phrase (latest query)', () => {
    it('returns the most recent top-level session', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_older', { at: NOW - 2 * DAY });
      addSession(db, 'ses_newest', { at: NOW - 1 * DAY });
      addSession(db, 'ses_middle', { at: NOW - 1.5 * DAY });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, '');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_newest');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('does not return child sessions', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      addSession(db, 'ses_parent', { parentId: null, at: NOW - 1 * DAY });
      addSession(db, 'ses_child', { parentId: 'ses_parent', at: NOW - 0.5 * DAY });

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, '');
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('ses_parent');

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('returns empty array when sessions table is empty', () => {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);

      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();

      const results = find(opened, '');
      expect(results.length).toBe(0);

      opened.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  });

  describe('malformed part rows (PEWORK-1262)', () => {
    /** A part whose `data` is stored verbatim, so it can be invalid JSON the way a half-migrated row is. */
    function addRawPart(db, id, messageId, sessionId, rawData, { at = NOW - 1 * DAY } = {}) {
      db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(id, messageId, sessionId, at, at, rawData);
    }

    function withDb(build, check) {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);
      withTransaction(db, () => build(db));
      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();
      try {
        check(opened);
      } finally {
        opened.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    const session = (db, id, at, text) => {
      addSession(db, id, { at });
      addMessage(db, `msg-${id}`, id, { at });
      addPart(db, `part-${id}`, `msg-${id}`, id, { type: 'text', text }, { at });
    };

    it('still finds the earlier AND later valid candidates when a malformed row sits between them', () => {
      withDb(
        (db) => {
          session(db, 'ses_early', NOW - 3 * DAY, 'needle one');
          session(db, 'ses_late', NOW - 1 * DAY, 'needle two');
          addSession(db, 'ses_broken', { at: NOW - 2 * DAY });
          addMessage(db, 'msg-broken', 'ses_broken', { at: NOW - 2 * DAY });
          addRawPart(db, 'part-broken', 'msg-broken', 'ses_broken', '{"type":"text","text":"needle three');
        },
        (db) => {
          expect(find(db, 'needle').map((row) => row.id)).toEqual(['ses_late', 'ses_early']);
        }
      );
    });

    it('skips blank and non-JSON payloads without hiding a valid match', () => {
      withDb(
        (db) => {
          session(db, 'ses_ok', NOW - 1 * DAY, 'needle');
          addSession(db, 'ses_empty', { at: NOW - 1 * DAY });
          addMessage(db, 'msg-empty', 'ses_empty', { at: NOW - 1 * DAY });
          addRawPart(db, 'part-empty', 'msg-empty', 'ses_empty', '');
          addRawPart(db, 'part-text', 'msg-empty', 'ses_empty', 'not json at all needle');
        },
        (db) => {
          expect(find(db, 'needle').map((row) => row.id)).toEqual(['ses_ok']);
        }
      );
    });

    it('keeps matching rows stored as JSON5 text or as JSONB, which json_extract reads, and does not count them', () => {
      withDb(
        (db) => {
          session(db, 'ses_plain', NOW - 3 * DAY, 'needle');
          for (const [id, at, raw] of [
            ['ses_json5', NOW - 2 * DAY, "{type:'text',text:'needle json5'}"],
            ['ses_jsonb', NOW - 1 * DAY, '{"type":"text","text":"needle jsonb"}'],
          ]) {
            addSession(db, id, { at });
            addMessage(db, `msg-${id}`, id, { at });
            if (id === 'ses_jsonb') {
              db.prepare(
                'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, jsonb(?))'
              ).run(`part-${id}`, `msg-${id}`, id, at, at, raw);
            } else {
              addRawPart(db, `part-${id}`, `msg-${id}`, id, raw, { at });
            }
          }
        },
        (db) => {
          expect(find(db, 'needle').map((row) => row.id)).toEqual(['ses_jsonb', 'ses_json5', 'ses_plain']);
          expect(countUnreadableParts(db, 0)).toBe(0);
        }
      );
    });

    it('counts unreadable parts in the window so a partial result is told apart from a clean no-match', () => {
      withDb(
        (db) => {
          session(db, 'ses_ok', NOW - 1 * DAY, 'needle');
          addSession(db, 'ses_broken', { at: NOW - 1 * DAY });
          addMessage(db, 'msg-broken', 'ses_broken', { at: NOW - 1 * DAY });
          addRawPart(db, 'part-broken-1', 'msg-broken', 'ses_broken', '{"type":');
          addRawPart(db, 'part-broken-2', 'msg-broken', 'ses_broken', '');
        },
        (db) => {
          expect(countUnreadableParts(db, 0)).toBe(2);
          expect(find(db, 'absent phrase')).toEqual([]);
        }
      );
    });

    it('reports zero unreadable parts on a clean database, and ignores unreadable rows outside the window and in child sessions', () => {
      withDb(
        (db) => {
          session(db, 'ses_ok', NOW - 1 * DAY, 'needle');
          addSession(db, 'ses_old', { at: NOW - 30 * DAY });
          addMessage(db, 'msg-old', 'ses_old', { at: NOW - 30 * DAY });
          addRawPart(db, 'part-old', 'msg-old', 'ses_old', '{broken', { at: NOW - 30 * DAY });
          addSession(db, 'ses_child', { parentId: 'ses_ok', at: NOW - 1 * DAY });
          addMessage(db, 'msg-child', 'ses_child', { at: NOW - 1 * DAY });
          addRawPart(db, 'part-child', 'msg-child', 'ses_child', '{broken');
        },
        (db) => {
          expect(countUnreadableParts(db, NOW - 7 * DAY)).toBe(0);
          expect(countUnreadableParts(db, 0)).toBe(1);
        }
      );
    });

    it('orders equal-timestamp phrase matches by id, newest id first, whatever the insertion order', () => {
      for (const order of [
        ['ses_a', 'ses_c', 'ses_b'],
        ['ses_c', 'ses_b', 'ses_a'],
        ['ses_b', 'ses_a', 'ses_c'],
      ]) {
        withDb(
          (db) => {
            for (const id of order) session(db, id, NOW - 1 * DAY, 'tie needle');
          },
          (db) => {
            expect(find(db, 'tie needle').map((row) => row.id)).toEqual(['ses_c', 'ses_b', 'ses_a']);
          }
        );
      }
    });

    it('orders equal-timestamp latest sessions by id too, so the no-phrase answer is deterministic', () => {
      for (const order of [
        ['ses_a', 'ses_b'],
        ['ses_b', 'ses_a'],
      ]) {
        withDb(
          (db) => {
            for (const id of order) addSession(db, id, { at: NOW - 1 * DAY });
          },
          (db) => {
            expect(find(db, '').map((row) => row.id)).toEqual(['ses_b']);
          }
        );
      }
    });
  });

  describe('an unreadable record that could change the winner (PEWORK-1468)', () => {
    const T = NOW - 2 * DAY;

    /** A top-level session with one readable text part. */
    function readable(db, id, at, text) {
      addSession(db, id, { at });
      addMessage(db, `msg-${id}`, id, { at });
      addPart(db, `part-${id}`, `msg-${id}`, id, { type: 'text', text }, { at });
    }

    /** A session whose only record is unreadable, so what it says cannot be searched. */
    function unreadableSession(db, id, at, { parentId = null } = {}) {
      addSession(db, id, { at, parentId });
      addMessage(db, `msg-${id}`, id, { at });
      db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(`part-${id}`, `msg-${id}`, id, at, at, '{"type":"text","text":"needle');
    }

    function withDb(build, check, { wal = false } = {}) {
      const dir = mkdtempSync(join(tmpdir(), 'fsi-test-'));
      const dbPath = join(dir, 'test.db');
      const db = createDb(dbPath);
      if (wal) db.exec('PRAGMA journal_mode = WAL');
      withTransaction(db, () => build(db));
      const opened = openDb(dbPath);
      expect(opened).not.toBeNull();
      try {
        check(opened, db);
      } finally {
        opened.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    const ids = (rows) => rows.map((row) => row.id);

    it('lists a newer session with an unreadable record, ahead of an older readable match', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
          unreadableSession(db, 'ses_new', T);
        },
        (db) => {
          const found = lookup(db, 'needle');
          expect(ids(found.rows)).toEqual(['ses_old']);
          expect(found.unreadable).toBe(1);
          expect(ids(found.ahead)).toEqual(['ses_new']);
        }
      );
    });

    it('lists a newer session whose other records are readable and do not match', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
          readable(db, 'ses_new', T, 'something else');
          db.prepare(
            'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
          ).run('part-new-broken', 'msg-ses_new', 'ses_new', T, T, '{broken');
        },
        (db) => {
          expect(ids(lookup(db, 'needle').ahead)).toEqual(['ses_new']);
        }
      );
    });

    it('does not list an unreadable session that ranks behind the match', () => {
      withDb(
        (db) => {
          readable(db, 'ses_new', T, 'needle');
          unreadableSession(db, 'ses_old', T - DAY);
        },
        (db) => {
          const found = lookup(db, 'needle');
          expect(ids(found.rows)).toEqual(['ses_new']);
          expect(found.unreadable).toBe(1);
          expect(found.ahead).toEqual([]);
        }
      );
    });

    it('does not list the matching session itself, whatever else it holds', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
          readable(db, 'ses_same', T, 'needle');
          db.prepare(
            'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)'
          ).run('part-same-broken', 'msg-ses_same', 'ses_same', T, T, '{broken');
        },
        (db) => {
          const found = lookup(db, 'needle');
          expect(ids(found.rows)).toEqual(['ses_same', 'ses_old']);
          expect(found.unreadable).toBe(1);
          expect(found.ahead).toEqual([]);
        }
      );
    });

    it('breaks an equal update time by id, the way the phrase query ranks matches', () => {
      for (const [match, broken, listed] of [
        ['ses_b', 'ses_c', ['ses_c']],
        ['ses_b', 'ses_a', []],
        // Ids are compared as bytes, as `ORDER BY` does: every uppercase letter sorts before every lowercase one.
        ['ses_B', 'ses_a', ['ses_a']],
        ['ses_a', 'ses_B', []],
      ]) {
        withDb(
          (db) => {
            readable(db, match, T, 'needle');
            unreadableSession(db, broken, T);
          },
          (db) => {
            const found = lookup(db, 'needle');
            expect(ids(found.rows)).toEqual([match]);
            expect(ids(found.ahead)).toEqual(listed);
          }
        );
      }
    });

    it('ignores an unreadable record in a child session, which a phrase search never returns', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
          // One really unreadable root, behind the match, so that the sessions ahead are looked up at all.
          unreadableSession(db, 'ses_broken_older', T - 2 * DAY);
          unreadableSession(db, 'ses_child', T, { parentId: 'ses_old' });
        },
        (db) => {
          const found = lookup(db, 'needle');
          expect(ids(found.rows)).toEqual(['ses_old']);
          expect(found.unreadable).toBe(1);
          expect(found.ahead).toEqual([]);
        }
      );
    });

    it('does not list a newer session whose only records are JSON5 or JSONB, which are readable', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - 2 * DAY, 'needle');
          // One really unreadable record, so that the sessions ahead are looked up at all.
          unreadableSession(db, 'ses_broken_older', T - 3 * DAY);
          for (const [id, at, jsonb] of [
            ['ses_json5', T, false],
            ['ses_jsonb', T + 1, true],
          ]) {
            addSession(db, id, { at });
            addMessage(db, `msg-${id}`, id, { at });
            db.prepare(
              `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ${jsonb ? 'jsonb(?)' : '?'})`
            ).run(
              `part-${id}`,
              `msg-${id}`,
              id,
              at,
              at,
              jsonb ? '{"type":"text","text":"other"}' : "{type:'text',text:'other'}"
            );
          }
        },
        (db) => {
          const found = lookup(db, 'needle');
          expect(ids(found.rows)).toEqual(['ses_old']);
          expect(found.unreadable).toBe(1);
          expect(found.ahead).toEqual([]);
        }
      );
    });

    it('lists sessions that share an update time by id, newest id first', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
          for (const id of ['ses_x', 'ses_z', 'ses_y']) unreadableSession(db, id, T);
        },
        (db) => {
          expect(ids(lookup(db, 'needle').ahead)).toEqual(['ses_z', 'ses_y', 'ses_x']);
        }
      );
    });

    it('lists no more than five, newest first', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
          for (let i = 1; i <= 7; i++) unreadableSession(db, `ses_new${i}`, T + i);
        },
        (db) => {
          expect(ids(lookup(db, 'needle').ahead)).toEqual(['ses_new7', 'ses_new6', 'ses_new5', 'ses_new4', 'ses_new3']);
        }
      );
    });

    it('counts and lists a newer unreadable session when the window starts exactly at the match', () => {
      withDb(
        (db) => {
          readable(db, 'ses_ancient', T - 3 * DAY, 'needle');
          readable(db, 'ses_old', T - DAY, 'needle');
          unreadableSession(db, 'ses_new', T);
        },
        (db) => {
          const found = lookup(db, 'needle', T - DAY);
          expect(ids(found.rows)).toEqual(['ses_old']);
          expect(found.unreadable).toBe(1);
          expect(ids(found.ahead)).toEqual(['ses_new']);
        }
      );
    });

    it('compares update times inside the database, so a value beyond a JavaScript number neither breaks nor blurs the order', () => {
      // Both are above 2**53, so a JavaScript number cannot tell them apart, and reading either one back as a number
      // throws. The newer one is unreadable and must still be named, and the readable match must still be found.
      withDb(
        (db) => {
          readable(db, 'ses_match', 9223372036854775806n, 'needle');
          unreadableSession(db, 'ses_newer', 9223372036854775807n);
        },
        (db) => {
          const found = lookup(db, 'needle');
          expect(ids(found.rows)).toEqual(['ses_match']);
          expect(ids(found.ahead)).toEqual(['ses_newer']);
        }
      );
    });

    it('leaves the connection usable when a read fails part way', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T, 'needle');
        },
        (db) => {
          const failing = new Proxy(db, {
            get(target, property) {
              if (property === 'prepare') {
                return () => {
                  throw new Error('read failed');
                };
              }
              const member = Reflect.get(target, property, target);
              return typeof member === 'function' ? member.bind(target) : member;
            },
          });
          expect(() => lookup(failing, 'needle')).toThrow('read failed');
          // The transaction it opened was closed, or this would fail to start another.
          expect(ids(lookup(db, 'needle').rows)).toEqual(['ses_old']);
        }
      );
    });

    it('reports no uncertainty without a phrase, because that lookup never reads a record', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
          unreadableSession(db, 'ses_new', T);
        },
        (db) => {
          const found = lookup(db, '');
          expect(ids(found.rows)).toEqual(['ses_new']);
          expect(found.unreadable).toBe(0);
          expect(found.ahead).toEqual([]);
        }
      );
    });

    it('reads the matches, the count and the sessions ahead from one snapshot', () => {
      withDb(
        (db) => {
          readable(db, 'ses_old', T - DAY, 'needle');
        },
        (db, writer) => {
          let written = false;
          // A session with an unreadable record is committed by another connection right after the matches are read.
          const racing = new Proxy(db, {
            get(target, property) {
              if (property !== 'prepare') {
                const member = Reflect.get(target, property, target);
                return typeof member === 'function' ? member.bind(target) : member;
              }
              return (sql) => {
                const statement = target.prepare(sql);
                return {
                  all: (...args) => {
                    const result = statement.all(...args);
                    if (!written) {
                      written = true;
                      unreadableSession(writer, 'ses_new', T);
                    }
                    return result;
                  },
                  get: (...args) => statement.get(...args),
                };
              };
            },
          });
          const found = lookup(racing, 'needle');
          expect(written).toBe(true);
          expect(ids(found.rows)).toEqual(['ses_old']);
          expect(found.unreadable).toBe(0);
          expect(found.ahead).toEqual([]);
          // The write is real: a later lookup sees it.
          expect(ids(lookup(db, 'needle').ahead)).toEqual(['ses_new']);
        },
        { wal: true }
      );
    });

    describe('the command', () => {
      function run(build, args = ['needle'], env = {}) {
        const dir = mkdtempSync(join(tmpdir(), 'fsi-cli-'));
        const dbPath = join(dir, 'test.db');
        const db = createDb(dbPath);
        const now = Date.now();
        withTransaction(db, () => build(db, now));
        db.close();
        try {
          const result = spawnSync(process.execPath, [SCRIPT, ...args], {
            encoding: 'utf8',
            env: { ...process.env, KILO_DB: dbPath, FIND_SESSION_DAYS: '3650', NODE_NO_WARNINGS: '1', ...env },
          });
          return { stdout: result.stdout, stderr: result.stderr, status: result.status };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      const hour = 60 * 60 * 1000;

      it('prints no session ID and exits 2 when a newer session holds an unreadable record', () => {
        const result = run((db, now) => {
          readable(db, 'ses_old', now - 5 * hour, 'needle');
          unreadableSession(db, 'ses_new', now - hour);
        });
        expect(result.stdout).toBe('');
        expect(result.status).toBe(2);
        expect(result.stderr).toContain('No session ID is printed');
        expect(result.stderr).toMatch(/unreadable\s+ses_new/);
        expect(result.stderr).toMatch(/newest readable match\s+ses_old/);
      });

      it('prints the ID and says what was skipped when only an older session holds an unreadable record', () => {
        const result = run((db, now) => {
          readable(db, 'ses_new', now - hour, 'needle');
          unreadableSession(db, 'ses_old', now - 5 * hour);
        });
        expect(result.stdout).toBe('ses_new\n');
        expect(result.status).toBe(0);
        expect(result.stderr).toContain('1 unreadable (invalid JSON) record(s) were skipped');
        expect(result.stderr).not.toContain('No session ID is printed');
      });

      it('prints the ID without a warning on a clean database', () => {
        const result = run((db, now) => {
          readable(db, 'ses_ok', now - hour, 'needle');
        });
        expect(result.stdout).toBe('ses_ok\n');
        expect(result.status).toBe(0);
        expect(result.stderr).not.toContain('unreadable');
      });

      it('keeps status 1 and an empty stdout for no match, and says the search may be incomplete', () => {
        const result = run((db, now) => {
          readable(db, 'ses_ok', now - hour, 'something else');
          unreadableSession(db, 'ses_broken', now - 2 * hour);
        });
        expect(result.stdout).toBe('');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('may be incomplete');
      });

      it('still prints the newest session when no phrase is given', () => {
        const result = run((db, now) => {
          readable(db, 'ses_old', now - 5 * hour, 'needle');
          unreadableSession(db, 'ses_new', now - hour);
        }, []);
        expect(result.stdout).toBe('ses_new\n');
        expect(result.status).toBe(0);
      });
    });
  });
});
