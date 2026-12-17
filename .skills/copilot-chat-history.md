---
name: copilot-chat-history
description: Locate and query GitHub Copilot Chat panel and Agent sessions from Chronicle, agent-host, and JSONL stores. Read-only, local-first.
---

# Copilot Chat History

Use this skill to find, search, summarize, or export historical GitHub Copilot Chat conversations. Do not authenticate to GitHub or access remote hosts unless explicitly authorized.
Another local agent host may use it only when it has authorized filesystem access to the relevant Copilot data store; an inaccessible store is an unknown source, not evidence that no session exists.

## Safety

- Open every database read-only with `sqlite3 -readonly`; never run `INSERT`, `UPDATE`, `DELETE`, `VACUUM`, migrations, or repair commands during a search.
- Copilot databases may use WAL. If a writer is active, query the live database read-only or stop the writer before making a forensic copy. A copy must include the `.db`, `.db-wal`, and `.db-shm` files together.
- Treat transcripts as sensitive. Redact tokens, API keys, credentials, connection strings, private URLs, and secrets before showing or exporting results.
- Do not send local transcript content or database rows to external services. Use local read-only queries and share only minimal, redacted excerpts in the authorized destination.
- Search only the documented user-data roots and the workspace roots relevant to the request. Do not scan an entire home directory by default.
- `state.vscdb` is an index, not a transcript. Copilot Agent metadata and any persisted turns or edits may be in the agent-host registry and per-session database; their contents and completeness vary by version.

## Critical: What Chronicle Tracks (and What It Doesn't)

**Chronicle (`session-store.db`) is not a complete index of VS Code Copilot activity.** It stores Copilot Chat history, but Copilot Agent sessions using the separate `agent-host-copilotcli` provider may not appear there. It also does NOT track:

- Kilo/kilocode sessions (separate SQLite at `~/.local/share/kilo/kilo.db`)
- Sessions from other AI coding agents (Cursor, Windsurf, etc.)
- VS Code sessions where Copilot Chat was not opened
- Copilot Agent sessions absent from Chronicle — see the Copilot Agent Sessions section for the separate agent-host stores.

An empty Chronicle search does not prove the Copilot session is absent. Check the relevant agent-host stores before concluding it was deleted.

## Discover the Stores

### Current Chronicle Store (SQLite)

The current Copilot Chat extension uses a normalized SQLite store with FTS5:

```
VS Code stable:
  macOS:   ~/Library/Application Support/Code/User/globalStorage/github.copilot-chat/session-store.db
  Linux:   ~/.config/Code/User/globalStorage/github.copilot-chat/session-store.db
  Windows: %APPDATA%\Code\User\globalStorage\github.copilot-chat\session-store.db

VS Code Remote SSH:
  ~/.vscode-server/data/User/globalStorage/github.copilot-chat/session-store.db
```

Also check `Code - Insiders`, VSCodium, and user-data-profile variants by replacing `Code/User` with the applicable product/profile path.

**Always inspect schema first** — the store is versioned and columns change:

```bash
copilot_db="~/Library/Application Support/Code/User/globalStorage/github.copilot-chat/session-store.db"
sqlite3 -readonly "$copilot_db" ".tables"
sqlite3 -readonly "$copilot_db" ".schema"
```

The current upstream implementation uses `SCHEMA_VERSION = 3`; installed databases can lag or differ. The database's own `schema_version` and table definitions take precedence.

Observed schema includes (varies by version):

- `sessions` — metadata: `id`, `cwd`, `repository`, `host_type`, `branch`, `summary` (raw JSON), `agent_name`, `agent_description`, `created_at`, `updated_at`
- `turns` — conversation turns: `id`, `session_id`, `turn_index`, `user_message`, `assistant_response`, `timestamp`
- `session_files` — files touched per session
- `session_refs` — external references (PRs, issues, commits)
- `checkpoints` — compaction checkpoints with sections
- `search_index` — FTS5 virtual table: `content`, `session_id`, `source_type`, `source_id`
- `schema_version` — single-row table with version integer

**Important caveats** (tracked in VS Code issue #312292):

- `sessions.cwd`, `sessions.agent_name`, `sessions.agent_description` are often empty strings locally
- `sessions.summary` contains raw JSON blobs, not plain text
- `turns.assistant_response` is frequently empty; prefer `turns.user_message` + FTS5 `search_index`
- `session_files` and `session_refs` are often empty
- **FTS5 `search_index` coverage is incomplete** — observed as low as 45 rows across 19 sessions; many sessions have zero indexed content
- `agent_name` may identify the kind of session represented by a row; do not assume every Copilot Agent session is represented in Chronicle. Search the separate agent-host stores as well.

### Chronicle Commands (preferred query surface)

Before raw SQLite inspection, prefer Chronicle commands in the chat input:

| Command                     | Description                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `/chronicle:search <query>` | Search sessions by keyword, file path, or PR/issue reference                                                           |
| `/chronicle:standup`        | Summarize recent coding sessions into a standup report (last 24h default)                                              |
| `/chronicle:tips`           | Analyze recent session history and suggest ways to use Copilot more effectively                                        |
| `/chronicle:cost-tips`      | Identify opportunities to reduce token usage and Copilot cost                                                          |
| `/chronicle:reindex`        | Rebuild the local index and sync session data to your account; run only with the user's explicit authorization to sync |

Relevant settings:

- `github.copilot.chat.localIndex.enabled` (default `true`) — enable local session tracking (prerequisite for sync)
- `chat.sessionSync.enabled` (documented default `false`) — opt in to syncing sessions to your GitHub account
- `chat.sessionSync.excludeRepositories` — repository patterns to exclude from sync

### File Stores (fallback when Chronicle DB absent/incomplete)

**Priority order — check each until you find content:**

1. **Extension Transcripts (readable event stream)**
   `<extension-context.storageUri>/transcripts/*.jsonl`
   The current writer creates `transcripts/` beneath the extension context's workspace-specific `storageUri`; resolve that URI for the active product/profile and do not assume the files are in `globalStorage`. The URI may be unavailable when no workspace or folder is open. This is one workspace-scoped transcript store, not a complete index for every Copilot session. Each JSONL entry has a type and data payload. The current upstream writer uses transcript version 1 and producer `copilot-agent`; its cleanup targets 20 files, oldest first, but skips active sessions, so more than 20 files may remain. Cleanup runs when a session starts. See the [upstream writer](https://github.com/microsoft/vscode/blob/main/extensions/copilot/src/extension/chat/vscode-node/sessionTranscriptService.ts) and [ExtensionContext API](https://code.visualstudio.com/api/references/vscode-api#ExtensionContext).
   This store is separate from Chronicle's SQLite index; presence or absence in one does not prove presence or absence in the other.

2. **chatSessions Delta Journals (append-only, must replay)**  
   `<User>/workspaceStorage/<hash>/chatSessions/*.jsonl`  
   **Format:** `kind: 0` (root), `kind: 1` (set), `kind: 2` (append), `kind: 3` (delete).  
   **One reported case (VS Code #295813, Feb 2026, Copilot Chat v0.37.6):** The reporter described a workspace where the `kind: 0` snapshot contained one request despite several exchanges. The issue was closed as not planned with an `info-needed` label, so it does not establish a general persistence failure. If a target chat appears incomplete, inspect and replay its journal entries and corroborate against other stores.

3. **Legacy/Other**  
   `<User>/globalStorage/emptyWindowChatSessions/*.jsonl`  
   `<User>/globalStorage/transferredChatSessions/*.json`  
   `<User>/workspaceStorage/<hash>/chatEditingSessions/<sessionId>/contents/` — edit operations, not conversation

`<User>` = `~/Library/Application Support/Code/User` (macOS), `~/.config/Code/User` (Linux), `%APPDATA%\Code\User` (Windows).  
**Always read `workspace.json` first** to map hash → folder: `{"folder": "file:///path/to/repo"}`.  
**Known session-loss issues:**

- **VS Code #298602 (March 2026):** One report described a missing recent chat after an update; it was closed as a duplicate of [#298507](https://github.com/microsoft/vscode/issues/298507). Treat it as a case-specific diagnostic lead, not evidence of a general update regression. Inspect the relevant workspace and extension stores and their indexes for the affected profile.
- **VS Code #305818 (open feature request, Backlog, checked Dec 10, 2026):** Proposes finding and relinking sessions under an old `workspaceStorage/<hash>` after workspace moves or renames. Inspect the old hash when investigating a missing chat; the proposal is not evidence that every move loses session data. Extension transcripts, if present, are under the old extension context's actual `storageUri`.
- **VS Code #345833 (closed as completed, milestone 1.147):** Reported Copilot SDK sessions unavailable after a Dev Container rebuild. The reporter confirmed preservation with the Dev Containers state-volume setting in a prerelease; maintainers said stable rollout would be gradual and disabled by default initially. Check current Dev Containers and VS Code settings before applying this historical workaround. See [the issue](https://github.com/microsoft/vscode/issues/345833).
- **VS Code #343406 (open, stale/triage-needed as checked Dec 10, 2026):** A Remote SSH report describes Copilot CLI sessions being tombstoned after a switch to an untitled multi-root workspace. Treat it as a diagnostic report, not proof of the cause in another installation. See [the issue](https://github.com/microsoft/vscode/issues/343406).

## Query Chronicle SQLite

### List Sessions

```sql
SELECT
  id,
  cwd,
  repository,
  branch,
  agent_name,
  summary,
  created_at,
  updated_at
FROM sessions
ORDER BY updated_at DESC
LIMIT 50;
```

Search metadata with a bound parameter or an appropriately escaped `LIKE`/`instr` predicate. Include `cwd`, `repository`, `branch`, `agent_name`, and `summary` (often empty or JSON). This query only covers rows present in Chronicle; it cannot exclude or find Agent sessions that were never written there.

### Search Conversation Turns (basic)

```sql
SELECT
  s.id AS session_id,
  s.cwd,
  s.repository,
  s.branch,
  t.turn_index,
  t.user_message,
  t.assistant_response,
  t.timestamp
FROM sessions AS s
JOIN turns AS t ON t.session_id = s.id
WHERE instr(
  lower(coalesce(t.user_message, '') || ' ' || coalesce(t.assistant_response, '')),
  lower('TERM')
) > 0
ORDER BY s.updated_at DESC, t.turn_index;
```

**Note:** `assistant_response` is often empty. Prefer the FTS5 search below, but be aware of its limited coverage.

### Full-Text Search via FTS5 (use with caution — incomplete coverage)

```sql
SELECT
  s.id AS session_id,
  s.cwd,
  s.repository,
  s.branch,
  si.content,
  si.source_type,
  si.source_id,
  bm25(search_index) AS rank
FROM search_index AS si
JOIN sessions AS s ON s.id = si.session_id
WHERE search_index MATCH 'TERM'
ORDER BY rank
LIMIT 20;
```

The `search_index` table indexes: turn content (`source_type='turn'`), checkpoint sections (`checkpoint_overview`, `checkpoint_history`, `checkpoint_work_done`, `checkpoint_technical`, `checkpoint_files`, `checkpoint_next_steps`), and workspace artifacts (`source_type='workspace_artifact'`).

**Verified limitation:** FTS5 may index only a fraction of sessions. In testing, 19 sessions yielded only 45 indexed rows. Always cross-check with `turns` table if FTS5 returns no results.

### Search Files and References

```sql
SELECT
  s.id AS session_id,
  s.cwd,
  s.repository,
  f.file_path,
  f.tool_name,
  f.turn_index,
  f.first_seen_at
FROM sessions AS s
JOIN session_files AS f ON f.session_id = s.id
WHERE instr(lower(coalesce(f.file_path, '')), lower('TERM')) > 0
ORDER BY s.updated_at DESC, f.first_seen_at DESC;
```

```sql
SELECT
  s.id AS session_id,
  s.cwd,
  s.repository,
  r.ref_type,
  r.ref_value,
  r.turn_index
FROM sessions AS s
JOIN session_refs AS r ON r.session_id = s.id
WHERE instr(lower(coalesce(r.ref_value, '')), lower('TERM')) > 0
ORDER BY s.updated_at DESC;
```

Inspect `.schema session_refs` and `.schema checkpoints` before querying those tables because their fields can change between Copilot extension versions.

## Replay Copilot JSONL Journals

Use this read-only parser when `session-store.db` is absent, incomplete, or older than the available journals. It replays the `kind` operations and prints only matching turns. Set `TERM` to the search phrase and pass one journal path at a time.

```bash
term='TERM'
python3 - "/path/to/session.jsonl" "$term" <<'PY'
import json
import pathlib
import sys
from copy import deepcopy

path = pathlib.Path(sys.argv[1])
term = sys.argv[2].casefold()

def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for child in value.values():
            yield from strings(child)
    elif isinstance(value, list):
        for child in value:
            yield from strings(child)

def parent(root, keys, create=False):
    current = root
    for key in keys[:-1]:
        if isinstance(current, dict):
            if create and key not in current:
                current[key] = {}
            current = current.get(key)
        elif isinstance(current, list):
            try:
                index = int(key)
            except (TypeError, ValueError):
                return None, None
            if create:
                while len(current) <= index:
                    current.append({})
            if index >= len(current):
                return None, None
            current = current[index]
        else:
            return None, None
        if current is None:
            return None, None
    return current, keys[-1] if keys else None

def apply(root, entry):
    kind = entry.get("kind")
    keys = entry.get("k", [])
    if isinstance(keys, str):
        keys = [keys]
    value = entry.get("v")
    if kind == 0:
        return deepcopy(value) if isinstance(value, dict) else root
    if not keys:
        return root
    current, key = parent(root, keys, kind in (1, 2))
    if current is None or key is None:
        return root
    if kind == 1:
        if isinstance(current, dict):
            current[key] = deepcopy(value)
        elif isinstance(current, list):
            try:
                current[int(key)] = deepcopy(value)
            except (TypeError, ValueError, IndexError):
                pass
    elif kind == 2:
        if isinstance(current, dict):
            old = current.get(key)
            current[key] = (old if isinstance(old, list) else []) + [deepcopy(value)]
        elif isinstance(current, list):
            try:
                current[int(key)].append(deepcopy(value))
            except (TypeError, ValueError, IndexError):
                pass
    elif kind == 3:
        if isinstance(current, dict):
            current.pop(key, None)
        elif isinstance(current, list):
            try:
                current.pop(int(key))
            except (TypeError, ValueError, IndexError):
                pass
    return root

state = {}
for line in path.read_text(encoding="utf-8-sig").splitlines():
    if not line.strip():
        continue
    try:
        state = apply(state, json.loads(line))
    except json.JSONDecodeError:
        continue

requests = state.get("requests", []) if isinstance(state, dict) else []
if not isinstance(requests, list):
    requests = []
for index, request in enumerate(requests):
    if not isinstance(request, dict):
        continue
    text = "\n".join(
        chunk
        for field in ("message", "response")
        for chunk in strings(request.get(field))
    )
    if term and term not in text.casefold():
        continue
    print(json.dumps({
        "file": str(path),
        "session_id": state.get("sessionId") or path.stem,
        "title": state.get("customTitle") or state.get("title") or state.get("label") or "",
        "created": state.get("creationDate"),
        "turn": index,
        "text": text,
    }, ensure_ascii=False))
PY
```

**Watch for:** an empty or short `requests` array in a `kind: 0` root entry is not enough to conclude that later turns are missing. Replay the journal's `kind: 1` and `kind: 2` updates, then compare with other available stores. Issue [#295813](https://github.com/microsoft/vscode/issues/295813) is a single closed report, not confirmation of a common failure.

### Replay Extension Transcript JSONL (preferred — readable events)

For extension transcripts under the active extension context's `storageUri/transcripts/`, search the event payload:

```bash
jq -R -r --arg q 'TERM' '
  select(ascii_downcase | contains($q | ascii_downcase))
' "/path/to/transcript.jsonl"
```

Event types: `session.start`, `user.message`, `assistant.message`, `assistant.turn_start`, `assistant.turn_end`, `tool.execution_start`, `tool.execution_complete`. Extract `data.content`, `data.toolRequests`, etc. For structured extraction, use a Python script filtering by `type`.

## Copilot Agent Sessions (`agent-host-copilotcli`)

Copilot Agent sessions may use VS Code's agent-host storage instead of Chronicle. Search this
separately when Chronicle, transcripts, and `chatSessions` journals do not find a known Agent
session. This storage is versioned implementation detail, not a stable public API; inspect schemas
and tolerate missing tables, fields, or entries.

### Stores And Paths

`<Code>` is the VS Code data root. Common defaults are `~/Library/Application Support/Code` on
macOS, `~/.config/Code` on Linux, and `%APPDATA%\Code` on Windows. The macOS locations below were
observed locally; verify the actual root for Insiders, VSCodium, remote, and profile-specific
installations. `<User>` is `<Code>/User`.

| Store                | Common location                                                    | What it can provide                                      |
| -------------------- | ------------------------------------------------------------------ | -------------------------------------------------------- |
| Agent registry       | `<User>/globalStorage/agent-host.db`                               | Session/chat registry and chat metadata                  |
| Workspace index      | `<User>/workspaceStorage/<hash>/state.vscdb`                       | Cached `agentSessions.model.cache` cards                 |
| Per-session database | `<Code>/agentSessionData/<uuid>/session.db`                        | Session metadata, turns/checkpoints, file edits, usage   |
| Recent-session index | `<User>/globalStorage/agent-host-storage.json`                     | Recent session URIs and modification times               |
| Copilot SDK state    | SDK session-state directory (commonly `~/.copilot/session-state/`) | Persisted events for SDK-backed sessions, when available |

The UUID directory under `agentSessionData` matches the UUID in a session URI such as
`copilotcli:/<uuid>` or a resource such as `agent-host-copilotcli:/<uuid>`. Strip the prefix only
after checking that a UUID was extracted.

Current VS Code Agent Host can expose a newly allocated session at runtime as
`ahp-session:/<uuid>`. This provider-neutral URI identifies the host session; provider metadata
selects the agent. For local compatibility-backed sessions, `agent-host.db` may store that same
session under a provider-specific URI, such as runtime `ahp-session:/abc` and stored
`copilotcli:/abc`. Inspect the immutable `sessionStorageIdentity:` records in the database's
`metadata` table (their JSON values contain runtime, storage, and provider) to find the stored URI
before querying `sessions_v2`. Do not infer the provider from `ahp-session`, strip the URI prefix,
or query the registry with the runtime URI verbatim. Historical provider-scheme sessions may have
no identity record and keep their original address; absence of a record does not prove a session is
missing. This local mapping does not apply to remote or third-party host resources, whose advertised
URIs should be preserved. See the current Agent Host provider contract and `SessionStorageIdentity`
implementation in References.

### Inspect The Registry

Open the live database with `sqlite3 -readonly`; do not copy a database while it has a writer. If a
forensic copy is necessary, first inspect `PRAGMA journal_mode` and include the database's WAL and
SHM files when present. Inspect the versioned schema before querying:

```bash
# macOS default; set this to the actual VS Code data root/profile on other installations.
CODE_DIR="${VSCODE_DATA_DIR:-$HOME/Library/Application Support/Code}"
agent_db="$CODE_DIR/User/globalStorage/agent-host.db"
sqlite3 -readonly "$agent_db" "PRAGMA journal_mode;"
sqlite3 -readonly "$agent_db" ".tables"
sqlite3 -readonly "$agent_db" ".schema sessions_v2"
sqlite3 -readonly "$agent_db" ".schema chats_v2"
sqlite3 -readonly "$agent_db" ".schema session_folder_state"
sqlite3 -readonly "$agent_db" ".schema metadata"
```

In the observed schema, `sessions_v2` contains `session_uri`, `provider`, `start_time`,
`modified_time`, `session_generation`, `is_chat_backing`, and `payload`; `chats_v2` contains
`chat_uri`, `owner_session_uri`, `working_directories`, `is_read`, archive/tombstone fields, and
JSON `metadata`. Observed metadata placed a display summary at `$.data.summary`, with optional
`titleSource`, `changes`, and `interactivity`. Treat these paths as schema observations, not a
compatibility guarantee. `session_folder_state` may carry repository and branch data;
`session_chat_state` and `chats_v2.working_directories` may be empty. `chat_row_mirror` can point to
mirrored draft/local-turn data but may have no row. The `metadata` key/value table contains
reconciliation and identity records, not transcript text.

For a local runtime URI using `ahp-session:/<uuid>`, inspect its immutable storage-identity record
before querying the session row. In current local Agent Host schemas, the value records runtime URI,
stored URI, and provider; this bounded lookup returns only those records:

```sql
SELECT
  key,
  json_extract(value, '$.runtime') AS runtime_uri,
  json_extract(value, '$.storage') AS storage_uri,
  json_extract(value, '$.provider') AS provider
FROM metadata
WHERE key >= 'sessionStorageIdentity:'
  AND key < 'sessionStorageIdentity;'
  AND json_extract(value, '$.runtime') = 'ahp-session:/<uuid>';
```

Replace `<uuid>` with the validated UUID. Match `runtime_uri` exactly, then use `storage_uri` for
`sessions_v2.session_uri`. Do not infer the stored address by changing URI schemes.

List recorded session/chat rows. This returns one row per chat; inspect chat URI, parent, and origin
fields to distinguish default chats from subagent chats. Do not infer the role from an opaque URI.

```sql
SELECT
  s.session_uri,
  s.provider,
  s.start_time,
  s.modified_time,
  c.chat_uri,
  c.parent_chat,
  c.chat_order,
  c.origin,
  json_extract(c.metadata, '$.data.summary') AS title,
  json_extract(c.metadata, '$.data.titleSource') AS title_source,
  c.working_directories,
  c.archived,
  c.tombstoned
FROM sessions_v2 AS s
JOIN chats_v2 AS c ON c.owner_session_uri = s.session_uri
WHERE s.provider = 'copilotcli'
  AND c.tombstoned = 0
ORDER BY s.modified_time DESC
LIMIT 50;
```

The query deliberately does not filter on a chat URI shape: current Agent Host implementations can
use opaque chat URIs, and the URI format is not a stable way to identify a chat's role.

Search a title by replacing `TERM` with an SQL-escaped literal, or bind it through the calling
SQLite API. Replace the placeholder with the title you are looking for; avoid copying private chat
titles into this skill. This query searches all chat URI kinds:

```sql
SELECT
  s.session_uri,
  c.chat_uri,
  s.modified_time,
  json_extract(c.metadata, '$.data.summary') AS title,
  json_extract(c.metadata, '$.data.titleSource') AS title_source,
  c.working_directories,
  c.archived,
  c.tombstoned
FROM sessions_v2 AS s
JOIN chats_v2 AS c ON c.owner_session_uri = s.session_uri
WHERE s.provider = 'copilotcli'
  AND c.tombstoned = 0
  AND instr(lower(json_extract(c.metadata, '$.data.summary')), lower('TERM')) > 0
ORDER BY s.modified_time DESC;
```

`title_source` is metadata; report its stored value without inferring who chose the title. If
workspace/repository fields are empty, inspect `session_folder_state` for the matched
`session_uri`, then corroborate against `copilot.project.uri` in the per-session database.

```sql
SELECT folder_key, kind, value
FROM session_folder_state
WHERE session_uri = '<stored-session-uri>';
```

### Workspace Index (`state.vscdb`)

Map a workspace-storage hash to its folder by reading its `workspace.json`, then inspect that
workspace's database. The cached JSON array may help discover a title/resource, but it can be stale
and is not proof a session is currently running:

```sql
SELECT value FROM ItemTable WHERE key = 'agentSessions.model.cache';
```

If `ItemTable` or the key is absent, inspect that `state.vscdb` schema and the correct workspace
hash rather than treating the empty result as proof the session does not exist.

Observed entries can include `label`, `resource`, `status`, `archived`, `isRead`, `timing`,
`changes`, and `metadata.workingDirectoryPath`. `status` values are undocumented; `archived = false` means only
that the cached row is not marked archived. Do not infer a live process from either field.

```bash
# Set VSCODE_DATA_DIR for a non-default installation or profile.
: "${CODE_DIR:=${VSCODE_DATA_DIR:-$HOME/Library/Application Support/Code}}"
ws_db="$CODE_DIR/User/workspaceStorage/<hash>/state.vscdb"
sqlite3 -readonly "$ws_db" \
  "SELECT value FROM ItemTable WHERE key='agentSessions.model.cache'" \
| python3 -c "
import json, sys
raw = sys.stdin.read().strip()
if not raw:
    print('No agentSessions.model.cache value found', file=sys.stderr)
    raise SystemExit(0)
try:
    data = json.loads(raw)
except json.JSONDecodeError as error:
    raise SystemExit(f'Invalid agentSessions.model.cache JSON: {error}')
entries = data if isinstance(data, list) else []
term = 'TERM'.casefold()
for entry in entries:
    if not isinstance(entry, dict):
        continue
    if term in str(entry.get('label', '')).casefold():
        print(json.dumps({k: entry.get(k) for k in ('label', 'resource', 'status', 'archived', 'isRead', 'timing', 'changes', 'metadata')}, indent=2))
"
```

Replace `TERM` with the search term. The `status` value is included for observation
only; its enum is undocumented and must not be treated as a running-state guarantee.

### Per-Session Database

Extract the UUID from the `session_uri` or `resource`, validate it, then inspect the corresponding
session database read-only. Check its schema first because this database is versioned too:

```bash
# Copy the value returned by the registry/cache query; either URI prefix is accepted.
session_uri='copilotcli:/<uuid>'
: "${CODE_DIR:=${VSCODE_DATA_DIR:-$HOME/Library/Application Support/Code}}"
sid=$(printf '%s' "$session_uri" | grep -oiE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
test -n "$sid" || exit 1
sdb="$CODE_DIR/agentSessionData/$sid/session.db"
sqlite3 -readonly "$sdb" ".tables"
sqlite3 -readonly "$sdb" ".schema session_metadata"
sqlite3 -readonly "$sdb" ".schema turns"
sqlite3 -readonly "$sdb" ".schema file_edits"
sqlite3 -readonly "$sdb" ".schema turn_usage"
sqlite3 -readonly "$sdb" ".schema local_turns"
sqlite3 -readonly "$sdb" "SELECT key, value FROM session_metadata WHERE key IN ('customTitle','isArchived','copilot.workingDirectory','copilot.project.uri','defaultChatProviderData');"
sqlite3 -readonly "$sdb" "SELECT id, event_id, checkpoint_ref FROM turns ORDER BY id;"
sqlite3 -readonly "$sdb" "SELECT tool_call_id, substr(file_path,1,90), edit_type, added_lines, removed_lines FROM file_edits ORDER BY turn_id LIMIT 40;"
sqlite3 -readonly "$sdb" "SELECT substr(turn_id,1,24), json_extract(usage,'$.model'), json_extract(usage,'$.inputTokens'), json_extract(usage,'$.outputTokens'), json_extract(usage,'$.cacheReadTokens') FROM turn_usage ORDER BY turn_id LIMIT 40;"
sqlite3 -readonly "$sdb" "SELECT turn_id, chat_uri, seq, kind, length(payload) AS payload_bytes FROM local_turns ORDER BY seq LIMIT 40;"
```

Observed tables include `session_metadata`, `turns`, `local_turns`, `file_edits`, and `turn_usage`;
fields and tables vary. In some schemas, `defaultChatProviderData` holds opaque provider backing
data; follow it only when the value explicitly identifies an SDK session ID, and do not assume it
matches the Agent Host session ID. Empty `local_turns` or `chat_row_mirror` means that source has no replayable
turns, not that the session never existed. Treat `file_edits` and `turn_usage` as partial persisted
evidence, not a complete transcript. `local_turns.payload` may contain private conversation data;
inspect only a relevant turn and redact sensitive content before reporting it.

### Copilot SDK Session State

The Copilot SDK persists session state separately from the Agent Host registry and the per-session VS Code database. Its default state root is commonly `~/.copilot/session-state/`; the SDK can report the actual `sessionStatePath` for a live session. Prefer that reported path when available instead of deriving one from a VS Code session URI. Configuration and host locations can differ, and not every Copilot session uses this store. SDK state may contain `events.jsonl`; inspect the relevant entries only and redact sensitive content.

The SDK persistence guide describes saving session state after the first message and resuming it later. [VS Code issue #345833](https://github.com/microsoft/vscode/issues/345833) was closed after a Dev Containers state-volume setting was tested for preserving Copilot SDK sessions across rebuilds; verify current product settings if this remains an issue.

### Recent Activity Is Not Running State

The registry's `modified_time`, workspace cache timestamps (`lastRequestStarted` and
`lastRequestEnded`), file modification times, and `archived = false` can establish recent activity
or that a row is not marked archived. They do **not** establish that an agent process is currently
running. In particular, `lastRequestEnded` records a completed request, and `status` has no
documented enum. Confirm running state from the active VS Code session/host; otherwise report only
the observed timestamps and say that running state could not be determined from persisted data.

## Report Results

For each relevant result, report:

- Source: Copilot Chronicle DB, Copilot JSONL journal/transcript, agent-host registry, workspace index, per-session database, or Copilot SDK state
- Session ID, title or summary, workspace/cwd, repository, branch, and date
- The matching user/assistant text or a concise summary
- Whether the result came from a normalized table, FTS5, a replayed journal, transcript, or agent-host store
- Any ambiguity, missing transcript, stale workspace hash, or unreadable/corrupt record
- **Chronicle-specific:** report the stored `agent_name` value and whether FTS5 had coverage for that session; do not infer that Chronicle contains all Copilot Agent sessions.
- **Agent-session-specific:** report the provider (`copilotcli` when that is the stored value), `session_uri`/resource, title and raw `titleSource` value (for example `agent`, `auto`, or `user`), archive/tombstone fields, workspace/repository evidence, and the exact store queried. Distinguish recent activity from a verified running process.

Do not dump entire databases or unrelated sessions. If a session is missing from the UI but its files remain on disk, search orphaned `workspaceStorage` hashes and legacy stores before concluding that it was deleted.

**Key diagnostic:** If Chronicle has no sessions for a workspace you know had Copilot Chat activity, check:

1. Resolve the extension context's `storageUri` and check its `transcripts/` directory — it may contain content Chronicle missed
2. `workspaceStorage/<hash>/chatSessions/` — replay delta journal, but watch for empty `requests`
3. Whether the workspace was opened in a different VS Code profile/window (different hash)
4. Whether the user used a different tool (Kilo, Cursor, etc.) — Chronicle only tracks VS Code Copilot Chat
5. If a session is missing after an update, inspect the relevant workspace storage, extension storage, and `state.vscdb`; VS Code #298602 is a single report closed as a duplicate, not evidence of a general regression.
6. The chat may be a Copilot Agent session: check `agent-host.db` (`chats_v2.metadata` → `data.summary`), the relevant workspace's `state.vscdb` (`agentSessions.model.cache` → `label`), and `agentSessionData/<uuid>/session.db` (`session_metadata.customTitle`). These stores are separate from Chronicle and may not retain a complete transcript.

## References

- VS Code session history and Chronicle: https://code.visualstudio.com/docs/agents/run/sessions/session-history
- Copilot transcript writer: https://github.com/microsoft/vscode/blob/main/extensions/copilot/src/extension/chat/vscode-node/sessionTranscriptService.ts
- VS Code `ExtensionContext` storage URIs: https://code.visualstudio.com/api/references/vscode-api#ExtensionContext
- VS Code Agent Host session-provider addressing: https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/sessions/providers/agentHost/AGENT_HOST_SESSIONS_PROVIDER.md
- VS Code Agent Host session identity storage: https://github.com/microsoft/vscode/blob/main/src/vs/platform/agentHost/node/agentHostDatabase.ts
- VS Code Agent Host session identity mapping: https://github.com/microsoft/vscode/blob/main/src/vs/platform/agentHost/node/sessionStorageIdentity.ts
- VS Code chat-session storage implementation: https://github.com/microsoft/vscode/blob/main/extensions/copilot/src/platform/chronicle/node/sessionStore.ts
- Copilot transcript writer: https://github.com/microsoft/vscode/blob/main/extensions/copilot/src/extension/chat/vscode-node/sessionTranscriptService.ts
- Copilot SDK session persistence: https://github.com/github/copilot-sdk/blob/main/docs/features/session-persistence.md
- Copilot SDK session management and reported state paths: https://github.com/github/copilot-sdk/blob/main/docs/session-management.md
- Engram (VS Code Copilot Chat indexer): https://github.com/aasis21/engram
