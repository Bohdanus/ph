# King dispatch validator

A read-only check of whether a King work item may be dispatched. It reads one JSON snapshot, prints a report, and never connects to King, claims, transitions or edits anything (PEWORK-273, PEWORK-294). The claim RPC checks only that a card is Proposed; this checks the dependency graph too.

## Use

```sh
node scripts/king-dispatch-validator.mjs snapshot.json                  # full JSON report
node scripts/king-dispatch-validator.mjs snapshot.json --csv            # one line per row
node scripts/king-dispatch-validator.mjs snapshot.json --manifest       # eligible codes, dependencies first
node scripts/king-dispatch-validator.mjs snapshot.json --code PEWORK-n  # yes/no for one card
npm run king:dispatch-validate -- snapshot.json --code PEWORK-n
```

`--code` exit status: `0` eligible (one line on stdout, plus a `note:` line per accepted partial receipt), `1` not eligible (the lane and every reason on stderr, nothing on stdout), `2` usage or unreadable snapshot. A code that is not in the snapshot is `1` with reason `unknown-code`, never `0`. A duplicated code is `1` with `duplicate-code`.

## Making the snapshot

One read-only `SELECT` in the King SQL editor produces it: the card and everything it depends on, transitively. Replace the code pattern, run it, save the single `snapshot` value as `snapshot.json`. One commit-like word per row is enough for the reconciliation lane; whole UUIDs (chat ids) are removed first so they are not mistaken for commits.

```sql
with recursive closure(code) as (
  select code from work_items where code = 'PEWORK-250'
  union
  select d from closure c join work_items w on w.code = c.code, unnest(w.dependencies) d
)
select json_build_object(
  'version', 'king-readonly-snapshot',
  'now', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'rows', json_agg(json_build_object(
    'code', w.code, 'id', w.id, 'state', w.state, 'ownerAgentId', w.owner_agent_id,
    'attempt', w.attempt, 'claimedUntil', w.claimed_until,
    'evidence', (regexp_match(regexp_replace(coalesce(w.evidence, ''), '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '', 'gi'), '\m([0-9a-f]{9,40})\M'))[1],
    'dependencies', w.dependencies) order by w.id)
) as snapshot
from work_items w where w.code in (select code from closure);
```

Optional top-level keys you add by hand: `classification` (below), `phase` (`dispatch`, the default, or `closure`), `partialReceipts`, `knownShas`.

## Rules

- Only a `Proposed` row is ever eligible. `Review` is not `Done`. A row that is claimed, in progress, owned, or whose lease expired is reported and left alone; an expired claim is never taken over here.
- A `Proposed` row whose evidence contains a commit-like word (9 to 40 hex characters, an all-digit CI run id included) goes to the reconciliation lane and is not dispatched. That only ever errs towards holding a card back.
- An unclassified dependency is a hard prerequisite and must be `Done`. A dependency token that is not exactly the code of one row is unknown: a missing code, a `PEDEC-` decision id, a bare number (ambiguous with a Notion number), or a foreign `source:id`. An unknown token blocks the card on a `hard` or `decision` edge, and on a `verification` edge in the `closure` phase; it does not block on a `related` edge, or on a `verification` edge in the `dispatch` phase, because those edges do not gate. An unknown token is never read as satisfied.
- A hard cycle blocks every card in it. The report proposes (never applies) the edge changes that would break it.
- Duplicate codes or row ids make the rows involved unusable and are reported on each.

## Edge kinds (the `classification` object)

```json
{ "classification": { "PEWORK-257>PEWORK-85": "decision", "PEWORK-250>PEWORK-251": "related" } }
```

The key is `FROM>TO` and the value one of `hard` (default), `related` (never gates), `decision` (must be Done, in both phases), `verification` (gates only the `closure` phase). An unknown kind fails closed to `hard` and is listed in `edgeKindProblems`.

## What it does not do

- It does not read git: a SHA in evidence is only recognised by its shape. Resolving SHAs against history is a separate read-only tool (PEWORK-293).
- It cannot tell whether a card's own work is correct; it only says whether the board allows it to start.
- Changing `dependencies`, states or the claim function is outside this tool and needs the owner.

## Which stale `Proposed` rows are really in git? (PEWORK-293)

The validator only notices commit-like words. `scripts/king-reconcile-report.mjs` resolves them against this repository's git, read-only (`rev-parse`, `cat-file`, `merge-base`, `log`; never fetch or write), and prints one verdict per row:

```sh
node scripts/king-reconcile-report.mjs evidence.json          # JSON report
node scripts/king-reconcile-report.mjs evidence.json --csv    # one line per row
```

Input is `{ "rows": [ { "code": "PEWORK-n", "state": "Proposed", "evidenceWords": ["abc123def", ...] } ] }`. One read-only query makes it (the words are every distinct 9 to 40 character hex word in the evidence, with whole UUIDs removed):

```sql
select json_build_object('rows', json_agg(json_build_object(
  'code', w.code, 'state', w.state,
  'evidenceWords', (select coalesce(json_agg(distinct m[1]), '[]'::json) from regexp_matches(
      regexp_replace(coalesce(w.evidence, ''), '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '', 'gi'),
      '\m([0-9a-f]{9,40})\M', 'g') m)
) order by w.id)) as snapshot
from work_items w where w.state = 'Proposed' and w.code ~ '^PEWORK-';
```

Per word: `landed` (an ancestor of `origin/main`; the first merge on the way in is named), `landed-mirror-only` (on `mirror/main` only: a divergence to fix), `on-branch-only`, `not-found`, `not-a-commit`, `ambiguous` (two commits share the abbreviation; never resolved), `not-a-sha` (ten or more digits that no object has: a CI run id), `inconclusive` (git failed, a ref is missing, or the repository is shallow). Per row: `landed`, `mirror-only`, `inconclusive`, `possibly-landed` (no word landed, but a commit on `origin/main` names the card code in its subject, as rebased or squashed work would), `not-landed`, `no-candidates`. The two signals, SHA ancestry and card code in a subject, are reported separately and never merged. The report is evidence for a human; it never moves a card.

Run it where `origin/main` and `mirror/main` exist and the history is complete; in a shallow clone every answer git could give is `inconclusive`.
