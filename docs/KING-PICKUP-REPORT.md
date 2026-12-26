# Local pickup report

Run `node scripts/king-context.mjs --pickup-report snapshot.json` or pass `-` for
stdin. This reads a bounded, already authorized local snapshot. It does not
connect to King, claim work, change policy, or verify evidence. Do not include
message bodies or session transcripts.

The snapshot contains:

- `inventoryComplete`: true only when the relevant inventory and dependencies
  have been fully collected.
- `cards`: objects with `code`, `state`, `attempt`, `dependencies` (work codes), and
  boolean or unknown values for `unowned`, `prescreen`, `held`, `duplicate`,
  `landed`, `sourceVerified`, and `ownershipVerified`. Set the last two to
  true only after checking canonical Git and current ownership and overlapping
  work. Imported prescreens are not offerable until individually reconciled.
  Recycled attempts require a separate protected retry receipt and are excluded.
  A card may also carry `workCategory`: `coding` (with tests and docs),
  `research` (with reference work), `decision` (waiting on one, or deferred),
  `delivery` (publication, review, recovery) or `unknown`. Take it from the
  current authorized classification, never from a title or label; any other
  value is rejected.
- `sessions`: redacted objects with `complete` and ordered `events`. A
  `call` may carry nonnegative integer `inputTokens`, `outputTokens` and
  `cachedInputTokens`; an `edit` marks the first edit. Missing usage stays
  unknown. Cached input is part of input, not an additional token count; it is
  unknown when its containing input count is unknown.

The output separates verified offerable cards, excluded cards and unknowns.
The reserve floor is 10 and target 25. An incomplete inventory or any unknown
card makes the total and threshold results unknown. Session totals include only
calls before the first edit; a missing edit or incomplete receipt makes that
session unknown. A total is null if any session lacks that measure or no
sessions were supplied. Keep source receipts local and redacted.
The reserve's `reasons` map counts cards by their first applicable classification
reason; the top-level `version` identifies this output format.

`reserve.practical` is the part of the reserve there is code to write for.
`byCategory` counts verified offerable cards only, so with an incomplete
inventory or unknown cards it is what has been proved so far, not the whole.
Its `totalOfferable`, `floorMet` and `targetMet` apply the same floor and target
to `coding` alone, and are null whenever the reserve itself is unknown or any
offerable card has no category.
