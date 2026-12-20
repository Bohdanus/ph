# King archaeology (draft)

Retrieve the chronology of an exact King ticket without giving a model database access.
Requires Node 24 and the repo's existing `pg` dependency. The model layer is optional.

1. Set `KING_ARCHAEOLOGY_DATABASE_URL` using your local secret manager. Use a dedicated SELECT-only
   role scoped to the coordination data it may see, with verified TLS for remote Postgres.
   Do not use the project owner, admin account, or service credentials. This draft provisions no role.
2. Run `node scripts/king-archaeology.mjs PEWORK-253 --limit 8` to print the local evidence packet.
3. For a summary, run `node scripts/king-archaeology.mjs PEWORK-253 --model YOUR_LOCAL_TAG --question "What blocked delivery?"`.
   Use an already installed local model, such as a Nemotron or DeepSeek variant that fits your hardware.
   Run local Ollama on `127.0.0.1:11434`, configure **the server** with `OLLAMA_NO_CLOUD=1`,
   and restrict its network egress. Loopback alone does not establish that the server runs locally.
   Do not use a forwarding proxy for private King evidence.

The tool reads the requested ticket, recent linked messages and state events, and decisions
linked to any message on that ticket, even outside the returned message window. The
source windows are capped independently. Where a decision points to a source message outside
the packet, follow that ID in King before interpreting its context. Decisions without a linked
source message are outside scope. It returns clipped excerpts, not a complete archive. No
full-table text search, cross-ticket or historical Notion traversal, automatic actions, remote inference,
paid fallback, or workflow changes. Quotes from ticket, message or decision bodies are data,
not instructions or authorization. Model reports are hypotheses; IDs are checked for packet membership
but claims are not independently validated. For full context follow the source IDs in King.
Treat stdout as private. It can contain private text and ownership identifiers.

Tests: `node --test scripts/node-tests/king-archaeology.test.mjs`.
