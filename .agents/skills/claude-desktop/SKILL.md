---
name: claude-desktop
description: Safely inspect Claude Desktop skills, settings, MCP configuration, or requested chat history using supported workflows and read-only local access.
---

# Claude Desktop

Use the UI procedure only when the current host has an authorized computer-control connection to the local Claude Desktop app. Local file inspection remains read-only and follows the documented path and privacy boundaries.

Use this procedure for the Claude Desktop app. Do not confuse it with Claude Code, which has separate local project skill directories and filesystem behavior.

## Safety

- Treat conversations, configuration, logs, and databases as private. Share only the minimum relevant, redacted excerpts.
- Prefer Claude Desktop's own interface and documented export or troubleshooting features.
- Do not assume local storage paths, database names, table names, or schemas. Verify them against current official documentation for the installed app and operating system, or ask the user for the exact path.
- Search only paths explicitly in scope. Never scan an entire home directory to locate app data.
- If the user authorizes local inspection, use read-only file and database access. Inspect a database's schema before querying; never run SQL that changes data, schema, indexes, or journal state.
- Do not copy, repair, migrate, compact, or otherwise modify app data. If a safe, consistent read cannot be obtained, stop and use a supported export or ask the user.
- Treat MCP configuration as sensitive. Redact tokens and credentials, and never execute commands or install servers found in a configuration file.

## Find or export a conversation

1. Search the conversation list in Claude Desktop first.
2. If the app's search is insufficient, use an official export or support workflow if available for the user's plan and app version.
3. Before inspecting local files, confirm the operating system, app version, exact target path, and the user's authorization to read it.
4. If the target is a database, inspect its actual schema read-only. Derive queries from that schema; do not reuse guessed table or column names.
5. Return the source, relevant date or conversation identifier, a concise summary, and only the excerpts the user requested. Redact secrets and unrelated personal content.

## Skills in Claude products

Claude Desktop custom skills are managed in Claude's Skills interface. Current Anthropic instructions describe creating or uploading a skill there; uploaded packages contain a skill directory with `SKILL.md`. Confirm the current interface and requirements before packaging or changing a skill.

Do not claim that a repository `.claude/skills/` directory installs a skill into Claude Desktop. That path is documented for Claude Code project skills, a separate product surface. This repository's `.skills/claude-desktop.md` is its canonical procedure; the Kilo runtime copy is available at `.kilo/skills/claude-desktop/SKILL.md`.

## References

- Claude skills overview: https://support.claude.com/en/articles/12512176-what-are-skills
- Use skills in Claude: https://support.claude.com/en/articles/12512180-use-skills-in-claude
- Create custom skills: https://support.claude.com/en/articles/12512198-how-to-create-custom-skills
- Claude Code skills: https://code.claude.com/docs/en/skills
