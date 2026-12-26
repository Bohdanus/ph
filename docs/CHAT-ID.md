# Chat ID and commit trailers

Every commit has a `Chat` trailer identifying the session that produced it. Use the ID from the
agent host running this conversation; IDs from different hosts are not interchangeable.
Protected landing uses this same host-native ID for its lease owner; `main:landing land` and
recovery takeover reject timestamps, display labels, and other values that cannot identify a host session.
Owner records also require the ID form to match the declared host.

## Copilot SDK in VS Code

Read the current session metadata using the host's `get_current_session` tool. Use its `session`
value verbatim, including the host prefix. Copilot SDK sessions may return an
`ahp-session:/<UUID>` URI; Copilot CLI sessions may return a
`copilotcli:/<UUID>` URI. For example, a value like
`ahp-session:/01234567-89ab-4def-8123-456789abcdef` produces:

```text
Chat: ahp-session:/01234567-89ab-4def-8123-456789abcdef
```

The Copilot session URI is not a Kilo `ses_…` ID. There is no reliable mapping from either URI to a
Kilo session row; searching `kilo.db` for a prompt phrase can return an older, unrelated Kilo chat.
Do not substitute a search result or fabricate a `ses_` value when the current host provides a
different identifier.

Copilot hosts may expose either `copilotcli:/<UUID>` or `ahp-session:/<UUID>`; both identify a
Copilot session and must be preserved exactly as returned. The Linux baseline workflow accepts these
alongside Kilo IDs with `ses_` followed by 26 alphanumeric characters and RFC UUID thread IDs from
Codex. UUIDs must use a valid version and variant. Use the exact host-provided value; a descriptive
alias is not a session ID.

## Kilo sessions

Use the `ses_…` value returned by the Kilo session host. If it is not exposed directly, a read-only
search of Kilo's database can help locate candidates by a distinctive phrase from the current task.
Return enough context to verify the match; do not blindly take the first row:

### Using the `session:id` helper (recommended)

```sh
npm run --silent session:id -- "distinctive phrase copied verbatim from the current user request"
# or from any worktree:
# node scripts/find-session-id.mjs "distinctive phrase copied verbatim from the current user request"
```

The helper opens `~/.local/share/kilo/kilo.db` read-only (using the built-in `node:sqlite` module, so it
needs no `node_modules`), searches top-level sessions for the phrase, and prints the most recent match's
ID to stdout. `npm run --silent` suppresses npm's lifecycle banner, so command substitution captures
only the ID. The phrase must occur in the current user's request; do not use a branch name, workspace
label, or generic phrase that may only match another chat. Verify that the selected match is the
current conversation by running:

```sh
FIND_SESSION_VERBOSE=1 npm run --silent session:id -- "distinctive phrase copied verbatim from the current user request"
```

Records whose stored JSON is unreadable are skipped rather than failing the lookup. The helper counts those in
top-level sessions inside the time window and says so on stderr; records in a child session or outside the window are
not counted and are not mentioned. A skipped record can only change the answer if it belongs to a top-level session that ranks ahead of the newest
readable match (a newer update time, or the same time and a larger session id), because it could be a text part that
holds the phrase. Then the helper prints no session ID, lists those sessions on stderr and exits with status 2: look
at them yourself, or take the ID from the host. Skipped records in an older session or in the matching session itself
leave the answer unchanged, and a warning still says how many were skipped.
A "no matching session" answer (status 1) after records were skipped may be an incomplete search rather than a clean
miss. Ties on the update time resolve to the larger session id, so the answer does not depend on row order. The lookup
reads in one transaction, so a write that lands while it runs cannot make its parts disagree.

The verbose candidate list is written to stderr while the resolved ID stays on stdout. If the current
chat is absent, the phrase is ambiguous, or the selected row identifies another chat, choose a more
distinctive phrase from this request and retry; never take the newest unrelated result.

When no phrase is given, the helper falls back to the most recent top-level session across all
repositories. Do not use that fallback for a commit trailer. If the database cannot be opened or no
session matches, the helper exits with status 1 and a message on stderr. Status 0 means an ID was printed; status 2
means the newest readable match cannot be trusted (see above). Nothing is printed to stdout in either failure case.

Phrase searches are time-bounded to the last 7 days by default (override with
`FIND_SESSION_DAYS=N`); this keeps the query fast on multi-gigabyte databases where a full scan
can take tens of seconds. Passing no phrase skips the time bound, since the no-phrase query only
reads the small `session` table.

If the helper is unavailable, fall back to a manual read-only search:

```sh
sqlite3 -readonly "$HOME/.local/share/kilo/kilo.db" "
  SELECT s.id, s.title, s.directory,
         datetime(s.time_updated / 1000, 'unixepoch') AS updated
  FROM session s
  JOIN message m ON m.session_id = s.id
  JOIN part p ON p.message_id = m.id
  WHERE s.parent_id IS NULL
    AND s.time_updated >= (strftime('%s','now')-604800)*1000
    AND json_extract(p.data, '$.type') = 'text'
    AND lower(json_extract(p.data, '$.text')) LIKE '%distinctive%current%task%phrase%'
  ORDER BY s.time_updated DESC
  LIMIT 10;
"
```

The `s.time_updated` filter limits the scan to sessions from the last 7 days
(adjust `604800` seconds as needed); without it the query scans the entire
`part` table and can take tens of seconds on a large database.

Confirm the candidate's title, repository directory, and timestamps match the current chat. If the
current session is absent or multiple candidates remain, do not guess; use the session host's
identifier or ask the operator how this environment wants it recorded.

Kilo swarm commands may use a Kilo `ses_…` ID as `--agent`. The agent board otherwise identifies
work by branch, not by session ID; a Copilot URI is not a Kilo run ID.

## Codex CLI or Desktop sessions

Codex writes dated `sessions/YYYY/MM/DD/rollout-<timestamp>-<thread-id>.jsonl` logs under
`$CODEX_HOME` (default `~/.codex`). The first record is `session_meta`; `payload.id` is the
thread ID. See the [Codex rollout tests](https://github.com/openai/codex/blob/main/codex-rs/app-server/tests/common/rollout.rs).
Find the current chat by a distinctive phrase; `rg -l` prints paths only:

```sh
CODEX_HOME_DIR="${CODEX_HOME:-$HOME/.codex}"
rg -l -F --glob 'rollout-*.jsonl' -- "distinctive phrase from this chat" "$CODEX_HOME_DIR/sessions"
```

Read only the matching file's first line to print its ID, never its transcript:

```sh
SESSION_FILE="/matching/rollout-file.jsonl"
head -n 1 "$SESSION_FILE" | node -e '
let s=""; process.stdin.on("data", x => s += x); process.stdin.on("end", () => {
  const r=JSON.parse(s); if (r.type !== "session_meta") throw Error("not session_meta");
  const id=r.payload?.id ?? r.payload?.session_id; if (!id) throw Error("missing ID"); console.log(id);
});
'
```

Confirm the filename, date, repository, and timestamp match this chat. Use the ID verbatim:

```text
Chat: <codex-thread-id>
```

Do not use `npm run session:id` here; it searches Kilo. Never print a rollout file; it contains
private conversation history.
