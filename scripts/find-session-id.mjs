#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

import { resolveSessionDb } from './lib/worktree-inventory/chats.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
/**
 * Resolve the Kilo session ID (`ses_…`) for the current chat, for use as a
 * `Chat:` commit trailer (see docs/CHAT-ID.md).
 *
 * Usage:
 *   node scripts/find-session-id.mjs [phrase]
 *
 * Strategy:
 *   1. If [phrase] is given, search message text for it (case-insensitive).
 *      Up to 5 matches are listed on stderr; the most recent wins.
 *   2. Otherwise, fall back to the single most recent top-level session.
 *
 * Design goals:
 *   - Quick: a few read-only SQLite queries in one transaction, exits immediately. Phrase searches are
 *     time-bounded (default 7 days, override with `FIND_SESSION_DAYS`) so they
 *     do not scan the full multi-gigabyte `part` table on production databases.
 *   - Robust: built-in `node:sqlite` only — no dependency on node_modules.
 *     `openDb` guards the constructor; `main()` catches query errors.
 *   - Safe: opens the database read-only with `PRAGMA query_only = 1`.
 *   - Accessible: committed to the repo; invoke as `npm run session:id -- "phrase"`.
 *   - Testable: `openDb()`, `find()`, `countUnreadableParts()`, `findUnreadableAhead()` and `lookup()` are exported; the
 *     entry point is guarded so the module can be imported by tests.
 *
 * Output: prints the session ID to stdout (capturable in `$(...)` or backticks).
 *   Multiple matches and metadata go to stderr so stdout stays clean.
 *
 * Exit status: 0 an ID was printed; 1 no match, no database or a failed query; 2 the newest readable match cannot be
 *   trusted because a record the search had to skip belongs to a session that ranks ahead of it. Nothing is printed
 *   to stdout in the last two cases, so a caller that only captures stdout never acts on a guess.
 */

const dbPath = resolveSessionDb(homedir());

const DEFAULT_WINDOW_DAYS = 7;

/**
 * Escape `%` and `_` (SQLite LIKE wildcards) and `` in a search phrase so they
 * are treated as literals.  Combine with `ESCAPE '\'` in the SQL.
 */
function escapeLike(phrase) {
  return phrase.toLowerCase().replace(/[%_\\]/g, '\\$&');
}

/**
 * Open the session database read-only, or return `null` when it is absent.
 * Mirrors the `openDb` pattern in `lib/worktree-inventory/chats.mjs`.
 * A missing database is not an error — the caller decides how to handle it.
 */
export function openDb(path) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA query_only = 1;');
    return db;
  } catch {
    if (db) {
      try {
        db.close();
      } catch {}
    }
    return null;
  }
}

const PHRASE_QUERY = `
  SELECT DISTINCT s.id, s.title, s.directory, s.parent_id,
         datetime(s.time_updated / 1000, 'unixepoch') AS updated
  FROM session s
  JOIN message m ON m.session_id = s.id
  JOIN part p ON p.message_id = m.id
  WHERE s.parent_id IS NULL
    AND s.time_updated >= :sinceMs
    AND CASE
          WHEN json_valid(p.data, 11)
          THEN json_extract(p.data, '$.type') = 'text'
               AND lower(json_extract(p.data, '$.text')) LIKE :phrase ESCAPE '\\'
          ELSE 0
        END
  ORDER BY s.time_updated DESC, s.id DESC
  LIMIT 5
`;

/**
 * Parts whose `data` is not valid JSON, in the same sessions the phrase query searches. `json_extract` raises
 * on such a row, so the phrase query guards each row with `json_valid` inside a short-circuiting `CASE` and
 * skips it. This count lets the caller say that a search skipped rows rather than report a clean no-match.
 *
 * Flag 11 is RFC 8259 text (1), JSON5 text (2) or strictly valid JSONB (8): exactly what `json_extract` can read,
 * so a row it could match before is never skipped. The count is an upper bound, because an unreadable row's type
 * cannot be inspected, so it may not have been a text part at all.
 */
const UNREADABLE_PARTS_QUERY = `
  SELECT COUNT(*) AS n
  FROM session s
  JOIN message m ON m.session_id = s.id
  JOIN part p ON p.message_id = m.id
  WHERE s.parent_id IS NULL
    AND s.time_updated >= :sinceMs
    AND json_valid(p.data, 11) = 0
`;

/**
 * The top-level sessions that hold an unreadable part and rank AHEAD of the match `:bestId`, in the order the phrase
 * query ranks matches: `time_updated`, then `id`, both newest first. An unreadable part cannot be inspected, so it may
 * be a text part that holds the phrase, and then its session, not the match, is the answer. A session that ranks behind
 * the match, the match itself and any child session cannot change the winner, so none of them is returned. The match
 * came from the time window, so everything ranking ahead of it is inside the window too. The update time is compared
 * inside SQLite, never through a JavaScript number, so a stored value too large for one cannot blur or break the order,
 * and the id order is SQLite's own text order, the same one `ORDER BY` uses.
 */
const UNREADABLE_AHEAD_QUERY = `
  WITH best(ms) AS (SELECT time_updated FROM session WHERE id = :bestId)
  SELECT DISTINCT s.id, s.title, s.directory, s.parent_id,
         datetime(s.time_updated / 1000, 'unixepoch') AS updated
  FROM session s
  CROSS JOIN best
  JOIN message m ON m.session_id = s.id
  JOIN part p ON p.message_id = m.id
  WHERE s.parent_id IS NULL
    AND json_valid(p.data, 11) = 0
    AND (s.time_updated > best.ms OR (s.time_updated = best.ms AND s.id > :bestId))
  ORDER BY s.time_updated DESC, s.id DESC
  LIMIT 5
`;

const LATEST_QUERY = `
  SELECT s.id, s.title, s.directory, s.parent_id,
         datetime(s.time_updated / 1000, 'unixepoch') AS updated
  FROM session s
  WHERE s.parent_id IS NULL
  ORDER BY s.time_updated DESC, s.id DESC
  LIMIT 1
`;

/**
 * Search the Kilo session database for matching top-level sessions.
 * When `phrase` is non-empty, joins `session`/`message`/`part` to find
 * sessions whose text parts contain the phrase (case-insensitive, LIKE).
 * When `phrase` is empty, returns the single most recent top-level session.
 *
 * `sinceMs` bounds the phrase search to sessions updated at or after this
 * timestamp (milliseconds). Defaults to 0 (no bound) so callers that pass
 * no value scan every session; `main()` supplies a 7-day cutoff.
 * @returns {Array<{id:string,title:string,directory:string,parent_id:null,updated:string}>}
 */
export function find(db, phrase, sinceMs = 0) {
  if (phrase) {
    const stmt = db.prepare(PHRASE_QUERY);
    return stmt.all({ phrase: `%${escapeLike(phrase)}%`, sinceMs });
  }
  const stmt = db.prepare(LATEST_QUERY);
  return stmt.all();
}

/**
 * Count the unreadable (invalid JSON) text-search candidates a phrase search had to skip, for sessions updated at
 * or after `sinceMs`. A non-zero count means a phrase result, or its absence, may be incomplete.
 * @returns {number}
 */
export function countUnreadableParts(db, sinceMs = 0) {
  return Number(db.prepare(UNREADABLE_PARTS_QUERY).get({ sinceMs }).n);
}

/**
 * The unreadable sessions that rank ahead of the match `best` (see `UNREADABLE_AHEAD_QUERY`). A non-empty result means
 * `best` may not be the newest matching session.
 */
export function findUnreadableAhead(db, best) {
  return db.prepare(UNREADABLE_AHEAD_QUERY).all({ bestId: best.id });
}

/**
 * One lookup, read in one transaction so that a write landing between the reads cannot make them disagree: the
 * matches, the count of skipped records and the sessions that rank ahead of the best match all describe the same
 * database state.
 *
 * `rows` are the matches, newest first. `unreadable` counts the records skipped in the window. `ahead` lists the
 * sessions with an unreadable record that rank ahead of `rows[0]`; when it is not empty, `rows[0]` is not authoritative.
 * @returns {{rows: ReturnType<typeof find>, unreadable: number, ahead: ReturnType<typeof findUnreadableAhead>}}
 */
export function lookup(db, phrase, sinceMs = 0) {
  db.exec('BEGIN');
  try {
    const rows = find(db, phrase, sinceMs);
    const unreadable = phrase ? countUnreadableParts(db, sinceMs) : 0;
    // With nothing skipped, nothing can rank ahead, so the third read is saved.
    const ahead = rows.length > 0 && unreadable > 0 ? findUnreadableAhead(db, rows[0]) : [];
    return { rows, unreadable, ahead };
  } finally {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Nothing was written, so there is nothing to undo.
    }
  }
}

function main() {
  const phrase = process.argv[2] || '';
  const rawDays = parseInt(process.env.FIND_SESSION_DAYS || '', 10);
  const days = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : DEFAULT_WINDOW_DAYS;
  const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;

  const db = openDb(dbPath);
  if (!db) {
    if (!existsSync(dbPath)) {
      console.error(`find-session-id: database not found at ${dbPath} (set KILO_DB to override).`);
    } else {
      console.error(
        `find-session-id: cannot open ${dbPath} — check permissions or DB integrity (set KILO_DB to override).`
      );
    }
    process.exitCode = 1;
    return;
  }

  let rows;
  let unreadable = 0;
  let ahead = [];
  try {
    ({ rows, unreadable, ahead } = lookup(db, phrase, sinceMs));
  } catch (e) {
    console.error(`find-session-id: query failed: ${e.message}`);
    process.exitCode = 1;
    return;
  } finally {
    try {
      db.close();
    } catch {
      // best-effort close — results already captured
    }
  }

  const skipped = unreadable > 0 ? `${unreadable} unreadable (invalid JSON) record(s) were skipped` : '';

  if (rows.length === 0) {
    console.error(
      skipped
        ? `find-session-id: no matching Kilo session found, but ${skipped}, so the search may be incomplete.`
        : 'find-session-id: no matching Kilo session found'
    );
    process.exitCode = 1;
    return;
  }
  const best = rows[0];
  if (ahead.length > 0) {
    // A skipped record in a session that ranks ahead of the match may be the phrase itself, so the match is a guess.
    console.error(
      `find-session-id: ${skipped}; ${ahead.length >= 5 ? 'at least 5' : ahead.length} session(s) with such a record ` +
        `rank ahead of the newest readable match, so the newest matching session may be one of those. ` +
        `No session ID is printed.`
    );
    for (const r of ahead) console.error(`  unreadable  ${r.id}  ${r.title}  ${r.directory}  ${r.updated}`);
    console.error(`  newest readable match  ${best.id}  ${best.title}  ${best.directory}  ${best.updated}`);
    process.exitCode = 2;
    return;
  }
  if (skipped) {
    console.error(
      `find-session-id: warning: ${skipped}, none in a session that ranks ahead of the match, so it stands.`
    );
  }

  console.log(best.id);

  if (process.env.FIND_SESSION_VERBOSE === '1' || rows.length > 1) {
    for (const r of rows) {
      console.error(`  ${r.id}  ${r.title}  ${r.directory}  ${r.updated}`);
    }
    if (rows.length > 1) {
      console.error('find-session-id: multiple matches — using most recent.');
    }
  }
}

if (isEntryPoint(import.meta.url)) {
  main();
}
