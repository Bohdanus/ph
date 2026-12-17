---
name: claude-code-chat-history
description: Locate and read Claude Code transcripts from the CLI and the desktop Code tab, including subagent transcripts and the reports they handed back. Read-only, local-first, redacted.
---

# Claude Code chat history

Any local agent host may use this procedure only when it has authorized filesystem access to the relevant Claude Code data store. Keep the helper and its tests in the same skill bundle; an inaccessible store is an unknown source, not evidence that no session exists.

Use this skill to find and read past Claude Code conversations, the subagents they launched, and the reports those subagents returned. Typical questions: which chat handled a ticket, whether a subagent's advice reached the orchestrator, what a subagent actually reported.

## Scope

- Covers local Claude Code transcripts under `~/.claude/projects/` (or `$CLAUDE_PROJECTS_DIR`). This includes CLI sessions and Code-tab sessions of the desktop app.
- Does not cover Claude Desktop's own chat storage. Use `claude-desktop` for that. Kilo, Copilot and Codex histories have their own skills.
- Search only that directory tree. Do not scan the home directory or other users' data.

## Safety

- Read-only. The tool opens files for reading and writes only to stdout. Do not copy, rewrite or compact transcripts, and never commit transcript excerpts to the repository.
- Transcripts contain secrets: env dumps, session tokens, owner records. The tool masks common shapes (API keys, `token`/`secret`/`password` values, JWTs, bearer tokens, e-mail addresses, home-directory names). Masking is not a guarantee. Review output before quoting it.
- Quote the minimum: session id, record index, timestamp and the sentence you need. Never paste raw JSON records.

## Layout

- Main session: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`. The encoded cwd replaces `/` with `-`. Desktop scratch workspaces get their own project directories.
- Subagent transcript: `<encoded-cwd>/<session-id>/subagents/agent-<agent-id>.jsonl`.
- One JSON record per line: `type` (user, assistant, system, attachment, queue-operation, …), `timestamp` in UTC, and `message.content`, which is a string or a list of blocks (text, tool_use, tool_result, thinking).
- Launch: an `Agent` tool use (older logs: `Task`) with `input.model`, `input.subagent_type` and `input.description`. Its tool result contains `agentId: <id>`. Parallel batches repeat the same tool-use id in the log, so count launches by id.
- Handback: the subagent's final report is a `SubagentHandback` tool use in its own transcript. The parent receives it as a user record containing `<agent-message from="<id>">` or a `<task-notification>` with `<task-id>`.
- Session id: the file name and the `sessionId` field. In the desktop Code tab, `CLAUDE_CODE_SESSION_ID` holds the same value. Confirm it matches the file name before using it as a native chat ID.

## Commands

Run from the repository root. The tool needs only Python 3.8+ and the standard library.

```bash
python3 -I .skills/claude-code-chat-history/claude_transcripts.py sessions --days 1
python3 -I .skills/claude-code-chat-history/claude_transcripts.py grep 'PEWORK-355' --days 1 --max 40
python3 -I .skills/claude-code-chat-history/claude_transcripts.py agents <transcript.jsonl>
python3 -I .skills/claude-code-chat-history/claude_transcripts.py dump <transcript.jsonl> 25790 25813 --max-chars 600
python3 -I .skills/claude-code-chat-history/claude_transcripts.py handback <transcript.jsonl> a585cdf9
```

- `sessions` lists transcripts by modification time, with kind (main or subagent), record count and first prompt. `--days 0` lists everything.
- `grep` searches message text, tool inputs, tool results and queued prompts. It prints the session, record index, timestamp and a snippet.
- `agents` lists each launch once: record index, model, subagent type, description, agent id, and the record index of its handback (`none` if it never came back).
- `dump` prints a record range. The indexes come from `grep` or `agents`.
- `handback` prints the report. It prefers the subagent transcript and falls back to the parent's copy, which can be the only one left.
- `--root` overrides the projects directory.

Self-test: `python3 -I -m unittest discover -s .skills/claude-code-chat-history -p 'test_*.py'`.

## Procedure: did a subagent's advice reach its orchestrator?

1. `grep` the ticket code or a distinctive phrase from the subagent's description to find the parent transcript.
2. `agents` on that transcript. Find the launch. `handback=none` means no report returned to the parent.
3. `handback <transcript> <agent-id>` prints the full report. Check its length against the parent's copy.
4. Check whether the orchestrator used it. `grep` the agent id or a phrase from the report in later records. A record that begins "This session is being continued" is a compaction summary. It can drop detail that the earlier records still hold, so the full records are the authority.
5. Report the session id, record indexes and timestamps. Do not write the advice into King, the repository or a ticket unless asked.

## Known gaps

- `npm run task:start` accepts only the hosts `kilo`, `codex` and `copilot`. Claude sessions have used `--host codex` with their Claude session UUID as the native chat ID. Keep doing that until a Claude host exists.
- `docs/CHAT-ID.md` has no Claude Code section. For now the native ID is the session id above.
- A subagent transcript shows what the subagent wrote, not whether the orchestrator received it. Delivery is shown only by the parent's `agent-message` or `task-notification` record.
