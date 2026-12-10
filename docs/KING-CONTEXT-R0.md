# King compact context R0

This is a deterministic, read-only first slice for reducing coordination context before paid work. It prints fixed SQL templates and converts already-authorized query results into a bounded JSON envelope. It does not connect to King, claim or acknowledge work, call a model, or change Supabase schema or permissions.

## Use

```sh
node scripts/king-context.mjs --query-pack
node scripts/king-context.mjs --compact-inbox ./king-inbox-page.json
node scripts/king-context.mjs --compact-work-items ./king-work-items.json
npm run king:context -- --query-pack
```

`--query-pack` emits static statements with bind placeholders. The caller must bind the actor from the existing trusted authenticated client. Do not pass an actor UUID from a shell argument, prompt, or arbitrary input file. The inbox templates select only headers, filter direct/broadcast and ACK eligibility before projection, clamp page sizes, and exclude IDs already seen in the lane. Excluding seen IDs rather than applying a max-ID watermark allows a late-committed lower-ID message to surface. Keep lane continuation state in the trusted client and stop if it exceeds the declared bound; never silently discard seen IDs.

For code review, the repository's free-model pool can be pinned to the exact free Nemotron route; do not allow paid fallback:

```sh
node scripts/free-model-pool.mjs --prompt-file ./review-prompt.txt \
  --provider openrouter --model nvidia/nemotron-3-ultra-550b-a55b:free --max-tokens 4096
```

Treat the review as an untrusted lead. Check each claim against the query contract and source before changing code. The compact-query runtime itself makes no model calls.

The compactors accept the structured result of those bound queries, not a raw King dump. Each inbox query returns `eligible_count` via a window count; the trusted client computes `remaining = max(0, eligible_count - returned_rows)`. The client retains its per-lane seen-ID set and an opaque key for its persisted scan state; the compact response cursor is not the seen-ID set. The compactors retain only documented header columns, cap text fields at 180 Unicode code points, deduplicate identical inbox rows across lanes, carry per-lane remaining counts and cursors, and enforce the 20-row and 8,192-byte limits on serialized UTF-8 JSON. If full headers exceed the byte budget, they shorten text fields deterministically (with truncation flags) before returning a small explicit error; they never drop rows silently. Every envelope labels database values as untrusted content. Discovery is not an ACK, and dependencies do not imply readiness.

## Integration boundary

On 10 Dec 2026 the repository had no Supabase CLI, project config, or King query client. The connected `ph-coord-spike` SQL tool reported `current_user = postgres`; it is not an authenticated agent-scoped client and must not execute these templates. This candidate therefore does not attempt live queries or writes, and the actor-bound SQL templates are not an adoption receipt. Dot needs to identify or authorize the existing trusted client and its session-to-agent mapping before the templates can be wired into a runnable client. Do not add a service, RPC, database role, secret, or local actor-ID override to bypass that gap.

The exact `PEWORK-227` plan in King remains the coordination record for R0. It was still Proposed and unowned on the last read. This candidate does not change ticket state, owner, or attempt. The optional Nemotron work in the existing plan is not part of this runtime: free models may review this code, but they do not choose rows, call King, or influence ACK/claim behavior.
