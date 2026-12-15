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

The compactors accept the structured result of those bound queries, not a raw King dump. Each inbox query returns `eligible_count` via a window count; the trusted client computes `remaining = max(0, eligible_count - returned_rows)`. The client retains its per-lane seen-ID set and an opaque key for its persisted scan state; the compact response cursor is not the seen-ID set. The compactors retain only documented header columns, cap text fields at 180 Unicode code points, deduplicate identical inbox rows across lanes, carry per-lane remaining counts and cursors, and enforce the 20-row and 8,192-byte limits on serialized UTF-8 JSON. If full headers exceed the byte budget, they shorten text fields deterministically (with truncation flags) before returning a small explicit error; they never drop rows silently. Every envelope labels database values as untrusted content. Discovery is not an ACK, and dependencies do not imply readiness. A client must not add the rows of an `ok: false` result (for example `envelope_too_large`) to its seen set: nothing was rendered, so recording them as seen would hide them.

## Legacy and blank message links

Live inbox rows can carry a `work_item_code` that the strict `PEWORK-<positive integer>` shape rejects. The compactors repair this read-only, without rewriting any row. `compactInbox` accepts the exact string `PEWORK-R7` (the one legacy review-card code; exact equality, not a pattern) and marks the row `work_item_link: {status: "legacy_supported"}`. An exactly empty string becomes `work_item_code: null` with `work_item_link: {status: "blank_normalized"}`. Any other value (wrong case, padding, other letters, non-strings) becomes `work_item_code: null` with `work_item_link: {status: "unresolved", reason, followed: false}` plus a 24-code-point `value_preview` and `value_chars` for strings; the raw value is never used as a code, so it cannot be looked up or admit work. Blank and unresolved rows are listed in the envelope's `work_item_link_diagnostics` (id, PEMSG code, status, reason) with an `unresolved_work_item_links` count; both keys appear only when there is something to report, so ordinary pages are byte-identical to before. The page stays readable, every row still counts in its lane's `returned`, and nothing is ACKed or claimed. A page that cannot fit the byte budget fails with `envelope_too_large` and `work_item_link_diagnostics_not_emitted` instead of dropping diagnostics. Sender, audience, kind, reply link and cross-lane conflict checks are unchanged and still throw. The exact work item lookup (`--compact-work-items` and the `exactWorkItems` template) accepts only ordinary codes and the exact `PEWORK-R7`. Seen IDs mean "rendered", not "ACKed": an unresolved row stays unACKed in King and reappears whenever a fresh scan reaches it.

## Integration boundary

On 10 Dec 2026 the repository had no Supabase CLI, project config, or King query client. The connected `ph-coord-spike` SQL tool reported `current_user = postgres`; it is not an authenticated agent-scoped client and must not execute these templates. This candidate therefore does not attempt live queries or writes, and the actor-bound SQL templates are not an adoption receipt. Dot needs to identify or authorize the existing trusted client and its session-to-agent mapping before the templates can be wired into a runnable client. Do not add a service, RPC, database role, secret, or local actor-ID override to bypass that gap.

The exact `PEWORK-227` plan in King remains the coordination record for R0. It was still Proposed and unowned on the last read. This candidate does not change ticket state, owner, or attempt. The optional Nemotron work in the existing plan is not part of this runtime: free models may review this code, but they do not choose rows, call King, or influence ACK/claim behavior.
