# King compact context R0

This is a deterministic, read-only first slice for reducing coordination context before paid work. It prints fixed SQL templates and converts already-authorized query results into a bounded JSON envelope. It does not connect to King, claim or acknowledge work, call a model, or change Supabase schema or permissions.

## Use

```sh
node scripts/king-context.mjs --query-pack
node scripts/king-context.mjs --compact-inbox ./king-inbox-page.json
node scripts/king-context.mjs --compact-work-items ./king-work-items.json
npm run king:context -- --query-pack
```

`--query-pack` emits static statements with bind placeholders. Bind the actor from this chat's locally verified registered agent identity; never take an actor UUID from a shell argument, prompt, database content, or arbitrary input file. Prefer a trusted parameterized client. The approved raw SQL MCP is a shared privileged path that accepts arbitrary SQL; use it only with trusted callers. It does not bind placeholders: validate every value against the selected query's declared type, format, allowlist and bounds before quoting it, follow the `app.actor` write-attribution and scope rules in [the workflow](SUPABASE-WORKFLOW.md), and do not treat caller-asserted UUIDs or predicates as authentication or per-agent enforcement. The inbox templates select only headers, filter direct/broadcast and ACK eligibility before projection, clamp page sizes, and exclude IDs already seen in the lane. Excluding seen IDs rather than applying a max-ID watermark allows a late-committed lower-ID message to surface. Keep lane continuation state in the trusted client and stop if it exceeds the declared bound; never silently discard seen IDs.

For code review, check the live free-model catalog and pin both provider and model. Prefer Solar Mini 4.5 when an exact provider route is listed and configured; otherwise choose a listed free route suitable for review. A two-flag pin refuses unknown or paid routes instead of falling back:

```sh
node scripts/free-model-pool.mjs --list
node scripts/free-model-pool.mjs --prompt-file ./review-prompt.txt \
  --provider 'provider-id-from-live-list' \
  --model 'model-id-from-live-list' --max-tokens 4096
```

Replace both placeholder values with a concrete provider/model pair from the live list. The
catalog can include router aliases (for example, IDs beginning with `~`) that this runner cannot
pin with `--model`; skip those and choose a concrete model ID. The two flags restrict the request
to that exact route, with no paid fallback. Availability can differ by provider and change over
time.

The `--list` command fetches catalogs; it does not prove that a provider CLI is logged in. In its output, `configured: false` means credentials or opt-in are missing, while `configured: null` means local CLI credentials were not checked. Confirm the login separately before using a CLI route with `null`.

Treat the review as an untrusted lead. Check each claim against the query contract and source before changing code. The compact-query runtime itself makes no model calls.

The compactors accept the structured result of those bound queries, not a raw King dump. Each inbox query returns `eligible_count` via a window count; the trusted client computes `remaining = max(0, eligible_count - returned_rows)`. The client retains its per-lane seen-ID set and an opaque key for its persisted scan state; the compact response cursor is not the seen-ID set. The compactors retain only documented header columns, cap text fields at 180 Unicode code points, deduplicate identical inbox rows across lanes, carry per-lane remaining counts and cursors, and enforce the 20-row and 8,192-byte limits on serialized UTF-8 JSON. If full headers exceed the byte budget, they shorten text fields deterministically (with truncation flags) before returning a small explicit error; they never drop rows silently. Every envelope labels database values as untrusted content. Discovery is not an ACK, and dependencies do not imply readiness. A client must not add the rows of an `ok: false` result (for example `envelope_too_large`) to its seen set: nothing was rendered, so recording them as seen would hide them.

## Legacy and blank message links

Live inbox rows can carry a `work_item_code` that the strict `PEWORK-<positive integer>` shape rejects. The compactors repair this read-only, without rewriting any row. `compactInbox` accepts the exact string `PEWORK-R7` (the one legacy review-card code; exact equality, not a pattern) and marks the row `work_item_link: {status: "legacy_supported"}`. An exactly empty string becomes `work_item_code: null` with `work_item_link: {status: "blank_normalized"}`. Any other value (wrong case, padding, other letters, non-strings) becomes `work_item_code: null` with `work_item_link: {status: "unresolved", reason, followed: false}` plus a 24-code-point `value_preview` and `value_chars` for strings; the raw value is never used as a code, so it cannot be looked up or admit work. Blank and unresolved rows are listed in the envelope's `work_item_link_diagnostics` (id, PEMSG code, status, reason) with an `unresolved_work_item_links` count; both keys appear only when there is something to report, so ordinary pages are byte-identical to before. The page stays readable, every row still counts in its lane's `returned`, and nothing is ACKed or claimed. Control characters, bidi controls, U+FEFF, U+200B and U+2028/2029 in `value_preview` are replaced with U+FFFD; joiners, tag characters, variation selectors and the soft hyphen are kept. As a last compaction step, a page that still does not fit drops the per-row `work_item_link` of blank and unresolved rows and empties the text fields, keeping `work_item_link_diagnostics` and setting `work_item_links_compacted: true`. A page that cannot fit the byte budget fails with `envelope_too_large` and `work_item_link_diagnostics_not_emitted` instead of dropping diagnostics. Sender, audience, kind, reply link and cross-lane conflict checks are unchanged and still throw. The exact work item lookup (`--compact-work-items` and the `exactWorkItems` template) accepts only ordinary codes and the exact `PEWORK-R7`. Seen IDs mean "rendered", not "ACKed": an unresolved row stays unACKed in King and reappears whenever a fresh scan reaches it.

## Integration boundary

The `ph-coord-spike` SQL connection reported `current_user = postgres`. It can write coordination rows and may bypass RLS. Follow [the workflow](SUPABASE-WORKFLOW.md) for authorized reads and writes. This approved route attributes actions through the registered identity and transaction-local `app.actor`; it does not provide the King adapter's authenticated runtime binding.

R0 helpers remain read-only. Their templates and tests do not establish live enrollment.

## Offline obligation report fixture

`scripts/lib/king-obligation-reconciliation.mjs` accepts explicit snapshot fixtures and returns a deterministic obligation report. It does not open a Supabase connection or call the authenticated King client. This is a data-model and fail-closed behavior fixture only; it does not prove that a live reader can obtain these records or that a live inbox can be reconciled.

The caller supplies separately keyed obligations, current work-item rows, immutable handoffs, delivery observations, content dispositions, explicit supersession evidence, an authorized supersession-authority roster, an `asOf` timestamp, and a completeness flag for every source. An obligation key is stable across repeated reports, while separate keys on the same work item remain separate. Its age begins at the first handoff and does not reset when a later message reports the same obligation. The exact seen-message-ID set is used for inbox continuation; a high numeric ID is never a watermark.

Only a reply to the latest handoff with the exact message ID and code, work item, attempt, evidence revision, sender, and recipient can be considered. Its content must be explicitly classified as verified and have an independent verifier. The reply itself proves delivery when there is no separate delivery receipt. A reply about older evidence does not clear a newer obligation. A blocked reply remains outstanding and carries its route and checkpoint; it is no longer shown as awaiting a reply. Explicit supersession requires a readable, verified source naming the exact old and new obligation, an authorized source sender, and a different verifier. Unreadable, unauthorized, contradictory, or incomplete evidence stays unknown or open. The report never writes an ACK, claim, owner, task state, receipt, or schema change.

The fixture includes the 16 Dec executor example: PEMSG-2271 preserves the attempt-1 candidate referenced by PEMSG-2260, but that reply changes the next work to candidate review and lawful disposition. It is not treated as an ACK, reassignment, or closure. The candidate reference is retained and the original obligation age remains visible.

PEWORK-227 remains the coordination record for this bounded R0 shadow slice. A fixture result is not proof of live runtime enrollment, rollout readiness, task completion, or authorization to change coordination state. Free-model review is advisory and does not choose rows, call King, or influence ACK/claim behavior.

### Local card size report

Run `npm run --silent king:context -- --card-size-report cards.json` on an
already-authorized local JSON array of objects with `code`, `body`, and optional
`evidence` fields. Use `-` for stdin. The report lists codes and UTF-8 byte counts
when body exceeds 4,096 bytes or evidence exceeds 2,048 bytes. It omits card
text, orders codes lexicographically, accepts at most 1,000 cards, 16 MiB of serialized input, and 8 MiB of
combined card text, and exits 2 for invalid
input. It does not connect to King or change cards.

The independent byte recommendations are not the deployed pickup size criterion.
`pickupSize` reports the combined PostgreSQL UTF-8 character count, whether it
is at most `limitChars` (6,000), and remaining characters (negative when over);
`sizeBlockedCount` counts cards failing that size criterion only. A 4,000-byte
ASCII body plus 2,001-byte ASCII evidence passes both byte recommendations but
fails the combined cap. A 4,097-byte ASCII body plus 100-byte evidence exceeds
the body recommendation but passes the combined cap. Unicode code points are
counted, not UTF-16 code units, UTF-8 bytes or visual graphemes; malformed text
(NUL or lone surrogates) is rejected.

Before hardening a card, run this report on its complete proposed body and
evidence. If over the cap, preserve details in a linked existing King document
or parent record and retain an executable compact card. Verify the saved card
and normal pickup selector afterward. A passing size criterion says nothing
about ownership, dependencies, other exclusions or overall eligibility.
