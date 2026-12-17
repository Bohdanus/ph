import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  executeChatSearch,
  extractCodexExcerpt,
  extractKiloExcerpt,
  matchCodexRollout,
  searchCodexRollouts,
  searchCodexSessions,
  searchCopilotSessions,
  searchKiloSessions,
  searchTermsFromQuery,
  validateTerm,
} from '../lib/chat-search.mjs';

// Terms from `searchTermsFromQuery` are compared as literal text everywhere (a bound
// LIKE pattern with escaped wildcards, `instr`, or `includes`), so the contract worth
// pinning is the representation: which characters a term may carry, and that the
// indexed and fallback paths both honour it.

const SINCE_MS = 0;

/** What a term may look like: the allowlisted core, then at most one `++` or `#`. */
const TERM_SHAPE = /^[\p{L}\p{M}\p{N}_.-]+(?:\+\+|#)?$/u;

function stripSuffix(term) {
  return term.replace(/(?:\+\+|#)$/, '');
}

/* ---------- fixtures ---------- */

const CPP_TEXT = 'I wrote the template metaprogram in c++ yesterday';
const CSHARP_TEXT = 'The service is plain C# with records';
const C_ONLY_TEXT = 'A plain c language program with pointers';

function makeKiloDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE session (id TEXT, title TEXT, directory TEXT, agent TEXT, time_updated INTEGER, parent_id TEXT);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (message_id TEXT, time_created INTEGER, session_id TEXT, data TEXT);
  `);
  const now = Date.now();
  const rows = [
    ['kilo-cpp', CPP_TEXT, now - 3000],
    ['kilo-csharp', CSHARP_TEXT, now - 2000],
    ['kilo-c', C_ONLY_TEXT, now - 1000],
  ];
  for (const [id, text, time] of rows) {
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL)').run(id, `Title ${id}`, '/tmp/x', 'kilo', time);
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(`${id}-m`, id, time, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(
      `${id}-m`,
      time,
      id,
      JSON.stringify({ type: 'text', text, synthetic: 0, ignored: 0 })
    );
  }
  return db;
}

function makeCodexDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE backfill_state (id INTEGER, status TEXT);
    INSERT INTO backfill_state VALUES (1, 'complete');
    CREATE TABLE threads (
      id TEXT, cwd TEXT, title TEXT, preview TEXT, first_user_message TEXT, model TEXT,
      model_provider TEXT, updated_at INTEGER, rollout_path TEXT, archived INTEGER
    );
  `);
  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)');
  insert.run('codex-cpp', '/x', CPP_TEXT, '', '', 'm', 'p', now - 3, null);
  insert.run('codex-csharp', '/x', '', CSHARP_TEXT, '', 'm', 'p', now - 2, null);
  insert.run('codex-c', '/x', '', '', C_ONLY_TEXT, 'm', 'p', now - 1, null);
  return db;
}

function makeCopilotDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE sessions (id TEXT, updated_at TEXT, cwd TEXT, repository TEXT, branch TEXT, agent_name TEXT, created_at TEXT);
    CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);
  `);
  const iso = new Date().toISOString();
  const rows = [
    ['copilot-cpp', CPP_TEXT],
    ['copilot-csharp', CSHARP_TEXT],
    ['copilot-c', C_ONLY_TEXT],
  ];
  for (const [id, text] of rows) {
    db.prepare('INSERT INTO sessions (id, updated_at, cwd) VALUES (?, ?, ?)').run(id, iso, '/x');
    db.prepare('INSERT INTO turns (session_id, turn_index, user_message, assistant_response) VALUES (?, ?, ?, ?)').run(
      id,
      0,
      text,
      ''
    );
  }
  return db;
}

function rolloutText(message) {
  return `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } })}\n`;
}

let codexHome;

beforeAll(() => {
  // The rollout reader only opens files under the working directory, HOME, /tmp or the OS temp directory.
  codexHome = mkdtempSync(
    join(process.platform === 'win32' ? process.env.HOME || homedir() : tmpdir(), 'chat-search-symbols-')
  );
  const sessions = join(codexHome, 'sessions');
  mkdirSync(sessions);
  writeFileSync(join(sessions, 'rollout-20261214-threadcpp.jsonl'), rolloutText(CPP_TEXT));
  writeFileSync(join(sessions, 'rollout-20261214-threadcsharp.jsonl'), rolloutText(CSHARP_TEXT));
  writeFileSync(join(sessions, 'rollout-20261214-threadc.jsonl'), rolloutText(C_ONLY_TEXT));
});

afterAll(() => {
  rmSync(codexHome, { recursive: true, force: true });
});

function makeMockComplete() {
  return vi.fn(async (prompt) => {
    if (prompt.includes('relevance-ranking')) {
      const count = (prompt.match(/--- Excerpt \d+/g) || []).length;
      return {
        content: JSON.stringify(Array.from({ length: count }, (_, i) => ({ index: i, relevance: 10 - i }))),
        source: 'mock',
        model: 'mock-model',
        finishReason: 'stop',
        usage: { prompt_tokens: 1, completion_tokens: 1 },
        requestCounts: { total: 1 },
      };
    }
    return {
      content: 'Synthesized.',
      source: 'mock',
      model: 'mock-model',
      finishReason: 'stop',
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      requestCounts: { total: 1 },
    };
  });
}

function makeStream() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
    },
    get output() {
      return chunks.join('');
    },
  };
}

/* ---------- the tokenizer ---------- */

describe('searchTermsFromQuery symbol terms', () => {
  it.each([
    ['C++', ['c++']],
    ['g++', ['g++']],
    ['C#', ['c#']],
    ['F# A#', ['f#', 'a#']],
    ['c++ and rust', ['c++', 'and', 'rust']],
    ['C#, f#; c++', ['c#', 'f#', 'c++']],
    ['c++ C++ c#', ['c++', 'c#']],
  ])('keeps the symbol suffix of %j', (query, expected) => {
    expect(searchTermsFromQuery(query)).toEqual(expected);
  });

  it.each([
    ['(c++)', ['c++']],
    ['"c++"', ['c++']],
    ['c++.', ['c++']],
    ['c++-', ['c++']],
    ['-c++', ['c++']],
    ['c++?', ['c++']],
    ['c#,', ['c#']],
  ])('trims surrounding punctuation from %j as it does for any other word', (query, expected) => {
    expect(searchTermsFromQuery(query)).toEqual(expected);
  });

  it('keeps the symbol suffix of non-Latin and numeric stems and of decomposed letters', () => {
    expect(searchTermsFromQuery('Я++')).toEqual(['я++']);
    expect(searchTermsFromQuery('7#')).toEqual(['7#']);
    expect(searchTermsFromQuery('é++')).toEqual(['é++']);
  });

  it('keeps leading-dot words as before: .NET stays net', () => {
    expect(searchTermsFromQuery('.NET')).toEqual(['net']);
    expect(searchTermsFromQuery('asp.net node.js')).toEqual(['asp.net', 'node.js']);
  });

  it('leaves Cyrillic, hyphen and ordinary phrases exactly as before', () => {
    expect(searchTermsFromQuery('Малювання слой')).toEqual(['малювання', 'слой']);
    expect(searchTermsFromQuery('e2e-test -hello- .world.')).toEqual(['e2e-test', 'hello', 'world']);
    expect(searchTermsFromQuery('How does the Brush tool work?')).toEqual([
      'how',
      'does',
      'the',
      'brush',
      'tool',
      'work',
    ]);
    expect(searchTermsFromQuery('a b')).toEqual(['a b']);
  });

  it.each([['+'], ['#'], ['++'], ['+++'], ['##'], ['+#'], ['# +'], ['c +'], ['c ++'], ['a +'], ['  ++  #  ']])(
    'never turns punctuation alone into a term: %j',
    (query) => {
      expect(searchTermsFromQuery(query)).toEqual([]);
    }
  );

  it('does not broaden a symbol that is not a trailing ++ or # after a letter or number', () => {
    expect(searchTermsFromQuery('c+')).toEqual([]);
    expect(searchTermsFromQuery('c+++')).toEqual([]);
    expect(searchTermsFromQuery('cc+++')).toEqual(['cc']);
    expect(searchTermsFromQuery('c##')).toEqual([]);
    expect(searchTermsFromQuery('cc##')).toEqual(['cc']);
    expect(searchTermsFromQuery('c++17')).toEqual(['c17']);
    expect(searchTermsFromQuery('c#sharp')).toEqual(['csharp']);
    expect(searchTermsFromQuery('a+b')).toEqual(['ab']);
    expect(searchTermsFromQuery('a+b++')).toEqual(['ab']);
    expect(searchTermsFromQuery('#hashtag')).toEqual(['hashtag']);
    expect(searchTermsFromQuery('+1')).toEqual([]);
    expect(searchTermsFromQuery('-++')).toEqual([]);
    expect(searchTermsFromQuery('c-++')).toEqual([]);
    expect(searchTermsFromQuery('cc-++')).toEqual(['cc']);
  });

  it('keeps a one-letter stem only with its suffix; a bare one-letter word is the old whole-query fallback', () => {
    expect(searchTermsFromQuery('c x')).toEqual(['c x']);
    expect(searchTermsFromQuery('c++ x')).toEqual(['c++']);
  });
});

describe('searchTermsFromQuery on very long runs of hyphens, dots and plus signs', () => {
  const RUN = 100_000;
  const BOUND_MS = 1000;

  function timed(query) {
    const started = performance.now();
    const terms = searchTermsFromQuery(query);
    return { terms, elapsed: performance.now() - started };
  }

  it.each([
    ['leading hyphens then c++', '-'.repeat(RUN) + 'c++', ['c++']],
    ['leading dots then c++', '.'.repeat(RUN) + 'c++', ['c++']],
    ['leading hyphens then c#', '-'.repeat(RUN) + 'c#', ['c#']],
    ['trailing alternating dots and hyphens after c++', 'c++' + '-.'.repeat(RUN), ['c++']],
    ['leading alternating dots and hyphens then a word', '-.'.repeat(RUN) + 'word', ['word']],
  ])('stays linear and exact for %s', (_label, query, expected) => {
    const { terms, elapsed } = timed(query);
    expect(terms).toEqual(expected);
    expect(elapsed).toBeLessThan(BOUND_MS);
  });

  it('stays linear for a long run inside a word', () => {
    const inner = 'a' + '-.'.repeat(RUN / 2) + 'x';
    const { terms, elapsed } = timed(inner);
    expect(terms).toEqual([inner]);
    expect(elapsed).toBeLessThan(BOUND_MS);
  });

  it('stays linear when removing plus signs joins a long run of hyphens', () => {
    const { terms, elapsed } = timed('a' + '+-'.repeat(RUN / 2) + 'x');
    expect(terms).toEqual(['a' + '-'.repeat(RUN / 2) + 'x']);
    expect(elapsed).toBeLessThan(BOUND_MS);
  });

  it('a run of hyphens alone keeps the old whole-query fallback of at most 60 characters', () => {
    const { terms, elapsed } = timed('-'.repeat(RUN) + 'x');
    expect(terms).toEqual(['-'.repeat(60)]);
    expect(elapsed).toBeLessThan(BOUND_MS);
  });
});

describe('searchTermsFromQuery quoting and operators', () => {
  const hostile = [
    '"c++" AND "c#"',
    'c++ OR rust NEAR/2 go',
    'NEAR(c++ c#, 5)',
    '* c++* "unterminated',
    "c++'; DROP TABLE session;--",
    '100% c++_ \\ c#',
    'c++ -rust +go ^start col:c#',
  ];

  it.each(hostile)('only emits the allowlisted representation for %j', (query) => {
    const terms = searchTermsFromQuery(query);
    for (const term of terms) {
      expect(term).toMatch(TERM_SHAPE);
      expect(validateTerm(stripSuffix(term))).toBe(true);
    }
  });

  it('drops quote, wildcard and grouping characters while keeping the symbol terms', () => {
    expect(searchTermsFromQuery('"c++" AND "c#"')).toEqual(['c++', 'and', 'c#']);
    expect(searchTermsFromQuery('NEAR(c++ c#, 5)')).toEqual(['nearc++', 'c#']);
    expect(searchTermsFromQuery('* c++* "unterminated')).toEqual(['c++', 'unterminated']);
    expect(searchTermsFromQuery('100% c++_ \\ c#')).toEqual(['100', 'c_', 'c#']);
  });

  it('keeps boolean words as plain terms and never as operators', () => {
    expect(searchTermsFromQuery('c++ OR rust')).toEqual(['c++', 'or', 'rust']);
  });

  it('leaves validateTerm itself strict: a bare symbol is not a valid term', () => {
    expect(validateTerm('c++')).toBe(false);
    expect(validateTerm('+')).toBe(false);
    expect(validateTerm('c')).toBe(true);
  });
});

/* ---------- indexed and fallback paths agree ---------- */

describe('symbol terms through the indexed searches', () => {
  it('Kilo LIKE finds c++ and c# and never the bare-c session', () => {
    const db = makeKiloDb();
    try {
      const cpp = searchKiloSessions(db, searchTermsFromQuery('c++'), SINCE_MS);
      expect(cpp.map((s) => s.id)).toEqual(['kilo-cpp']);
      const csharp = searchKiloSessions(db, searchTermsFromQuery('C#'), SINCE_MS);
      expect(csharp.map((s) => s.id)).toEqual(['kilo-csharp']);
    } finally {
      db.close();
    }
  });

  it('Kilo treats a symbol term as literal text, not as a pattern', () => {
    const db = makeKiloDb();
    try {
      // With the symbol dropped (the old behaviour) only a one-character stem is left.
      expect(searchTermsFromQuery('c language')).toEqual(['language']);
      expect(searchKiloSessions(db, ['c++'], SINCE_MS).map((s) => s.id)).toEqual(['kilo-cpp']);
      expect(searchKiloSessions(db, ['c#'], SINCE_MS).map((s) => s.id)).toEqual(['kilo-csharp']);
    } finally {
      db.close();
    }
  });

  it('Kilo escapes LIKE wildcards in a term so an underscore or percent sign matches only itself', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session (id TEXT, title TEXT, directory TEXT, agent TEXT, time_updated INTEGER, parent_id TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (message_id TEXT, time_created INTEGER, session_id TEXT, data TEXT);
    `);
    const now = Date.now();
    const rows = [
      ['literal-underscore', 'the snake_case name'],
      ['other-letter', 'the snakexcase name'],
      ['literal-percent', 'coverage was 100% today'],
      ['other-digits', 'coverage was 1000 today'],
    ];
    for (const [id, text] of rows) {
      db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL)').run(id, id, '/x', 'kilo', now);
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(`${id}-m`, id, now, '{}');
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(
        `${id}-m`,
        now,
        id,
        JSON.stringify({ type: 'text', text, synthetic: 0, ignored: 0 })
      );
    }
    try {
      expect(searchTermsFromQuery('snake_case')).toEqual(['snake_case']);
      expect(searchKiloSessions(db, ['snake_case'], SINCE_MS).map((s) => s.id)).toEqual(['literal-underscore']);
      expect(searchKiloSessions(db, ['100%'], SINCE_MS).map((s) => s.id)).toEqual(['literal-percent']);
      expect(searchKiloSessions(db, ['_'], SINCE_MS).map((s) => s.id)).toEqual(['literal-underscore']);
    } finally {
      db.close();
    }
  });

  it('Codex SQLite index finds c++ and c# and never the bare-c thread', () => {
    const db = makeCodexDb();
    try {
      expect(searchCodexSessions(db, searchTermsFromQuery('c++'), SINCE_MS).map((s) => s.id)).toEqual(['codex-cpp']);
      expect(searchCodexSessions(db, searchTermsFromQuery('c#'), SINCE_MS).map((s) => s.id)).toEqual(['codex-csharp']);
    } finally {
      db.close();
    }
  });

  it('Copilot turns find c++ and c# and never the bare-c turn', () => {
    const db = makeCopilotDb();
    try {
      expect(searchCopilotSessions(db, searchTermsFromQuery('c++'), SINCE_MS).map((s) => s.id)).toEqual([
        'copilot-cpp',
      ]);
      expect(searchCopilotSessions(db, searchTermsFromQuery('c#'), SINCE_MS).map((s) => s.id)).toEqual([
        'copilot-csharp',
      ]);
    } finally {
      db.close();
    }
  });

  it('a mixed phrase matches through its symbol term and its ordinary terms alike', () => {
    const db = makeKiloDb();
    try {
      const ids = searchKiloSessions(db, searchTermsFromQuery('c++ pointers'), SINCE_MS).map((s) => s.id);
      expect(ids.sort()).toEqual(['kilo-c', 'kilo-cpp']);
    } finally {
      db.close();
    }
  });
});

describe('symbol terms through the rollout fallback and the excerpt readers', () => {
  it('derives the fallback thread id from a native path when the rollout has no session metadata', async () => {
    const result = await matchCodexRollout(join('sessions', 'rollout-20261214-threadcpp.jsonl'), ['c++'], 0, {
      readRolloutFileImpl: async () => rolloutText(CPP_TEXT),
    });
    expect(result?.id).toBe('threadcpp');
  });

  it('the rollout scan finds c++ and c# and never the bare-c rollout', async () => {
    const cpp = await searchCodexRollouts(codexHome, searchTermsFromQuery('c++'), SINCE_MS);
    expect(cpp.map((s) => s.id)).toEqual(['threadcpp']);
    const csharp = await searchCodexRollouts(codexHome, searchTermsFromQuery('c#'), SINCE_MS);
    expect(csharp.map((s) => s.id)).toEqual(['threadcsharp']);
  });

  it('the Codex excerpt reader selects the c++ line only', async () => {
    const text =
      rolloutText(CPP_TEXT) + rolloutText('x1') + rolloutText('x2') + rolloutText('x3') + rolloutText(C_ONLY_TEXT);
    const result = await extractCodexExcerpt('/ignored', 'c++', 4000, { readRolloutFileImpl: async () => text });
    expect(result.excerpt).toContain('c++ yesterday');
    expect(result.excerpt).not.toContain('pointers');
    const none = await extractCodexExcerpt('/ignored', 'c++', 4000, {
      readRolloutFileImpl: async () => rolloutText(C_ONLY_TEXT),
    });
    expect(none).toBeNull();
  });

  it('the Kilo excerpt reader selects the c# text only', () => {
    const db = makeKiloDb();
    try {
      expect(extractKiloExcerpt(db, 'kilo-csharp', 'C#')?.excerpt).toContain('plain C# with records');
      expect(extractKiloExcerpt(db, 'kilo-c', 'C#')).toBeNull();
      expect(extractKiloExcerpt(db, 'kilo-cpp', 'c++')?.excerpt).toContain('c++ yesterday');
    } finally {
      db.close();
    }
  });
});

describe('symbol terms end to end', () => {
  it('the indexed Kilo path reaches synthesis with the c++ session and without the bare-c one', async () => {
    const completeImpl = makeMockComplete();
    const stderr = makeStream();
    const stdout = makeStream();
    const code = await executeChatSearch({
      query: 'c++',
      providers: 'kilo',
      quiet: true,
      stderr,
      stdout,
      resolveChatStores: () => ({ kiloDb: 'kilo', codexHome: '/nonexistent-codex-home', copilotDb: 'copilot' }),
      openReadOnlyDb: (path) => (path === 'kilo' ? makeKiloDb() : null),
      completeImpl,
    });
    expect(code).toBe(0);
    expect(stderr.output).toBe('');
    const prompts = completeImpl.mock.calls.map((call) => call[0]).join('\n');
    expect(prompts).toContain('template metaprogram in c++');
    expect(prompts).not.toContain('pointers');
    expect(prompts).not.toContain('records');
  });

  it('the term list used to pick sessions keeps the symbol, so a mixed query finds both sessions', async () => {
    // The excerpt readers re-derive their terms from the question themselves, so only the
    // session search can drop `kilo-cpp` here: without `c++` in its term list `pointers`
    // alone selects `kilo-c`, and the c++ session never reaches an excerpt.
    const completeImpl = makeMockComplete();
    const stdout = makeStream();
    const code = await executeChatSearch({
      query: 'c++ pointers',
      providers: 'kilo',
      quiet: true,
      stderr: makeStream(),
      stdout,
      resolveChatStores: () => ({ kiloDb: 'kilo', codexHome: '/nonexistent-codex-home', copilotDb: 'copilot' }),
      openReadOnlyDb: (path) => (path === 'kilo' ? makeKiloDb() : null),
      completeImpl,
    });
    expect(code).toBe(0);
    const prompts = completeImpl.mock.calls.map((call) => call[0]).join('\n');
    expect(prompts).toContain('template metaprogram in c++');
    expect(prompts).toContain('pointers');
    expect(prompts).not.toContain('records');
    expect(stdout.output).toMatch(/Sessions searched: 2\b/);
  });

  it('the Codex rollout fallback reaches synthesis with the c# rollout only', async () => {
    const completeImpl = makeMockComplete();
    const stderr = makeStream();
    const stdout = makeStream();
    const code = await executeChatSearch({
      query: 'C#',
      providers: 'codex',
      quiet: true,
      stderr,
      stdout,
      resolveChatStores: () => ({ kiloDb: 'kilo', codexHome, copilotDb: 'copilot' }),
      findLatestStateDb: () => null,
      completeImpl,
    });
    expect(code).toBe(0);
    expect(stderr.output).toBe('');
    const prompts = completeImpl.mock.calls.map((call) => call[0]).join('\n');
    expect(prompts).toContain('plain C# with records');
    expect(prompts).not.toContain('pointers');
    expect(prompts).not.toContain('metaprogram');
  });

  it('a query of lone punctuation still reports that no term could be extracted', async () => {
    const stderr = makeStream();
    const code = await executeChatSearch({
      query: '++ #',
      providers: 'kilo',
      quiet: true,
      stderr,
      stdout: makeStream(),
      resolveChatStores: () => ({ kiloDb: 'kilo', codexHome, copilotDb: 'copilot' }),
      openReadOnlyDb: () => makeKiloDb(),
    });
    expect(code).toBe(2);
    expect(stderr.output).toContain('could not extract search terms');
  });
});
