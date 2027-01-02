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

In `--csv` output (here and in the reconcile report below), a text cell that a spreadsheet would read as a formula
(it starts with `=`, `+`, `-` or `@`, possibly after whitespace, or with a tab or carriage return) gets a leading
apostrophe. The JSON report is unchanged.

`--code` exit status: `0` eligible (one line on stdout, plus a `note:` line per accepted partial receipt), `1` not eligible (the lane and every reason on stderr, nothing on stdout), `2` usage or unreadable snapshot. A code that is not in the snapshot is `1` with reason `unknown-code`, never `0`. A duplicated code is `1` with `duplicate-code`.

## Making the snapshot

One read-only `SELECT` in the King SQL editor produces it: the card and everything it depends on, transitively. Replace the code pattern, run it, save the single `snapshot` value as `snapshot.json`. The evidence is sent whole when it is short (1000 characters or fewer): a source-only planning record can only be recognized as a whole. A longer evidence is sent as a window of text around every commit-like word (90 characters before, 60 after, in either case), which is enough to find receipts. Each row also carries `evidenceComplete`: `true` only when the evidence was sent whole. The validator trusts a source-only planning record only on a row that says `evidenceComplete: true`; a window of a longer text, or a snapshot that does not say, is never recognized as one. Whole UUIDs (chat ids) are removed first so they are not mistaken for commits.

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
    'evidence', case when length(s.e) <= 1000 then nullif(s.e, '')
      else (select string_agg(m[1], ' ... ') from regexp_matches(s.e, '(.{0,90}\m[0-9a-f]{9,40}\M.{0,60})', 'gi') m) end,
    'evidenceComplete', length(s.e) <= 1000,
    'publicationBlockers', public.dependency_publication_blockers(w.code, w.dependencies),
    'dependencies', w.dependencies) order by w.id)
) as snapshot
from work_items w
cross join lateral (select regexp_replace(coalesce(w.evidence, ''),
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', ' ', 'gi') as e) s
where w.code in (select code from closure);
```

`publicationBlockers` needs the [publication gate](#publication-gate-pework-2222) migration. Until it is applied, delete that line from the query: the validator then reports `publication-unverified` for every card that has a dependency, and each prerequisite is checked by hand. Never write the field by hand.

Optional top-level keys you add by hand: `classification` (below), `phase` (`dispatch`, the default, or `closure`), `partialReceipts`, `knownShas`.

### Recycled attempts

An unowned Proposed row with an earlier attempt goes to reconciliation unless the snapshot producer supplies a verified
`priorAttemptDisposition` on that row. The normal SQL above deliberately supplies no disposition. Do not infer one
from a release, a message's mere existence, a missing SHA, or the row's current state.

The producer must verify the latest attempt and its release event against the King event history, and verify that
the referenced King message explicitly establishes a safe release or authorized continuation for that same row
and attempt. Preserve candidates for review or recovery. The pure validator checks the following normalized fields
for consistency. It cannot authenticate the producer or read King itself. A structurally valid
record in a JSON snapshot is insufficient.

```json
{
  "source": "king-work-item-event",
  "code": "PEWORK-1",
  "workItemId": 1,
  "attempt": 1,
  "kind": "released",
  "eventId": 42,
  "event": "state_change",
  "fromState": "In progress",
  "toState": "Proposed",
  "fromOwner": "11111111-1111-4111-8111-111111111111",
  "toOwner": null,
  "actorAgentId": "11111111-1111-4111-8111-111111111111",
  "dispositionRef": "PEMSG-123"
}
```

The other accepted kind is `continuation-authorized`. A `candidate-preserved` record always holds the row for
reconciliation. Missing, malformed, mismatched or unattributable records also hold it.

Programmatic callers may supply a separate `verifiedDispositionFingerprints` set to `validateDispatch` and
`compareDispatchSnapshots`. Only add `dispositionFingerprint(record)` after independently verifying the
event, latest attempt and message authority and content through the approved King read path. This set is a
trusted caller input, never a field read from the snapshot. The fingerprint binds the verified record and is
not proof of its authenticity. The CLI supplies no such set, so recycled rows remain held through the CLI.
The receipt is bound into the snapshot digest and preflight comparisons. A positive result remains advisory
and grants no claim authority.

### Snapshot digest and decision receipt

The report carries two different identifiers (PEWORK-1312):

- `digest` identifies the snapshot only. Its format is unchanged, so recorded values stay valid. It does not say what
  the caller trusted: the same digest can belong to an eligible and to a held result.
- `decision` identifies the verdict. It holds `version` (`dispatch-decision/1`), `snapshotDigest`, `phase`, the whole
  sorted `verifiedDispositionFingerprints` set the caller supplied, `resultDigest`, and a `digest` over those fields.
  An absent set, an empty set and entries that are not lower-case sha256 hex are the same context.

Record `decision.digest` when a verdict matters later. To compare against it, give `compareDispatchSnapshots` both
`expectedPriorDecisionDigest` and the `priorVerifiedDispositionFingerprints` that were trusted then;
`verifiedDispositionFingerprints` is what is trusted now, and `recheckVerifiedDispositionFingerprints` what is trusted
at the recheck (default: the same as now). The answer lists `added` and `revoked` trust under `verification`. Current trust
is never applied to the prior snapshot: a recorded decision without its context, or a recycled card compared under current
trust without the prior context, is `unknown`. A call with no trust at all still works and is labelled
`snapshot-only`: it compares rows and says nothing about an earlier decision. The receipt records what was trusted; it
is not proof, so verify again instead of feeding it back as trust.

## Rules

- Only a `Proposed` row is ever eligible. `Review` is not `Done`. A row that is claimed, in progress, owned, or whose lease expired is reported and left alone; an expired claim is never taken over here.
- A recycled Proposed row requires an explicit verified prior-attempt disposition as described above.
- A `Proposed` row whose evidence contains a commit-like word (9 to 40 hex characters in upper, lower or mixed case, an all-digit CI run id included) goes to the reconciliation lane and is not dispatched. That only ever errs towards holding a card back.
- The one closed exception is a source-only planning record (PEWORK-405): evidence that is, as a whole, `Exact source <link> ; static source reasoning; no test execution in this planning pass.` (or the tail `actual focused source tests required`, or the reasoning `static source reasoning and executed arithmetic counterexample`; more than one link allowed; or a bare list of links), where each `<link>` is `https://github.com/Bohdanus/ph/blob/<40 hex>/<file path>` or the same on `drguz69/lightshopy.com`, with an optional `#Lnn` or `#Lnn-Lnn`. The commit in such a link is the file version a card was planned against, not a delivery. The exception applies only to a row with `evidenceComplete: true`; with `false` or no field the row is held, with the extra reason `source-only-record-not-trusted:evidence-truncated` or `...-unknown`, so a window or an old snapshot never frees a card. Recognition is whole-record: one more sentence, a second commit, a numeric run id, a different repository or host, a short commit, a query string, an empty, `.` or `..` path segment, a `/commit/`, `/compare/` or `/tree/` link, a claim that something was implemented or tested, or the notes added when work is recorded on the card, and the record is no longer recognized, so every commit-like word in it counts and the card is held, exactly as before. There is no per-link or per-word exemption, and `king-reconcile-report.mjs` keeps its own separate, report-only base-URL rule.
- A card with dependencies is eligible only with `publicationBlockers: []`. That verdict covers every edge, whatever its classification, and under it a `Review` or `Ready for publication` prerequisite and a `PEDEC-` token count as satisfied. `Done` or a partial receipt alone releases nothing. Otherwise the reasons are `publication-unverified` or `unpublished:<blocker>`.
- An unclassified dependency is a hard prerequisite and must be `Done` (or covered by that verdict). A dependency token that is not exactly the code of one row is unknown: a missing code, a `PEDEC-` decision id, a bare number (ambiguous with a Notion number), or a foreign `source:id`. An unknown token blocks the card on a `hard` or `decision` edge, and on a `verification` edge in the `closure` phase; it does not block on a `related` edge, or on a `verification` edge in the `dispatch` phase, because those edges do not gate. An unknown token is never read as satisfied.
- A hard cycle blocks every card in it. The report proposes (never applies) the edge changes that would break it.
- Duplicate codes or row ids make the rows involved unusable and are reported on each. A prerequisite with a duplicate or missing row id satisfies nothing, neither by `Done` nor by a partial receipt (`unusable-dependency`).
- A partial receipt counts only with a non-blank text `slice` and the dependent's exact code in the `acceptedBy` list.

## Publication gate (PEWORK-2222)

`supabase/migrations/20270102000000_pework_2222_dependency_publication_gate.sql` is **not applied** by merging it; applying it needs owner authorization. It adds one predicate, `public.dependency_publication_blockers(code, dependencies)`, used by `pickup()`, by the query above, and by a trigger on every start of work: a move into `Claimed`, and a resume from `Blocked`, `Review` or `Ready for publication` to `In progress`. Work that is already `Claimed` or `In progress` is not judged again: its lease can be renewed after the proof is withdrawn. The trigger judges dependencies only; a `HOLD` note on a card does not stop `claim_work_item`, as before.

On application, every card with a `PEWORK-` dependency is refused until each edge has the rows below. That includes cards now in `Blocked`, `Review` or `Ready for publication`, which could not go back to work. A `PEDEC-` dependency needs only an `Approved`, unsuperseded decision. Other tokens are refused. The database owner runs every statement here, one per transaction.

1. **Accept a scope.** When the prerequisite is settled (`Review`, `Ready for publication` or `Done`), its reviewer reads the card:

   ```sql
   select w.attempt, public.publication_rework_mark(w.code) as rework_event,
     coalesce((select max(s.id) from public.accepted_scopes s where s.work_item_code = w.code), 0) as scope,
     coalesce((select max(r.id) from public.publication_receipts r where r.work_item_code = w.code), 0) as receipt
   from public.work_items w where w.code = 'PEWORK-1';
   ```

   and then prints and runs the record of the exact accepted commit, its tree, and the git object of every path in scope:

   ```sh
   node scripts/king-publication-receipt.mjs scope --ticket PEWORK-1 --attempt 2 --rework-event <rework_event> \
     --replaces <scope> --candidate <full sha> --recorded-by <agent uuid> --path scripts/lib/a.mjs
   ```

   It returns the `accepted_scope_id`. Cite that number in the handoff: it is the scope generation. **Whenever the accepted commit or required paths change, record a new scope, also when the card stays settled.** The newest scope is the current one and every receipt for an earlier one stops counting at once. Going back to work also spends the scope.

2. **Declare the edge.** Read the dependent's card and its fingerprint in one statement, `select title, body, lane, dependencies, public.card_declaration_mark(code) from public.work_items where code = 'PEWORK-2';`, so that an edit in between cannot attach the new fingerprint to what was read before it. For implementation work, name the paths the dependent needs, as they are in one accepted scope:

   ```sql
   insert into public.dependency_requirements (dependent_code, dependency_code, work_scope, accepted_scope_id, required_paths, declared_for, declared_by)
   values ('PEWORK-2', 'PEWORK-1', 'implementation', 12, array['scripts/lib/a.mjs'], '<fingerprint>', '<agent uuid>');
   ```

   A row counts only for the dependent as it was when declared. Once its title, body, lane or dependencies change, even by a typo fix, the blocker is `publication-requirement-outdated`: read the card, then delete the row and declare it again. Claims, new attempts, resumes and evidence do not change the fingerprint. A card already `Claimed`, even one whose work has not started, and work already running go on; the next start is judged again.

   A later scope of the prerequisite satisfies the edge only if it still has the same git object at each of these paths. Otherwise the blocker is `required-scope-changed`, and somebody has to look at the change and declare the edge again.

3. **Record the publication.** After the paired publication the publisher reads the card again (the query in step 1), fetches both remotes, and prints and runs the receipt for the current scope, with that scope's commit and every one of its paths:

   ```sh
   node scripts/king-publication-receipt.mjs receipt --ticket PEWORK-1 --attempt 2 --scope <scope> \
     --replaces <receipt> --candidate <full sha> --recorded-by <agent uuid> --path scripts/lib/a.mjs
   ```

   Both remotes must be the `github.com` repositories; a local copy or another host is refused. So is any other commit, path or object than the accepted ones.

Read from King first and look at git second, and never edit a printed statement. If the card has been reworked, or has a newer scope or receipt than was read, the insert is refused and records nothing: read and print again. The same statement run twice is refused the second time.

### Work that does not need the publication

Some work on a dependent changes no product code: repairing or reviewing its own open pull request, a read-only inventory, a test. It is released only by an explicit row with a reason, never by words in the card:

```sql
insert into public.dependency_requirements (dependent_code, dependency_code, work_scope, note, declared_for, declared_by)
values ('PEWORK-2', 'PEWORK-1', 'read-only-recovery', 'reviews the open pull request 55', '<fingerprint>', '<agent uuid>');
```

`work_scope` is `read-only-recovery` or `test-only`. The row covers one edge, and the prerequisite must still be settled. `pickup()` returns such edges in `non_implementation_dependencies`; whoever claims by name has to read the row. Rewriting the card, for example into implementation work, spends the row like any other. The database cannot see a worker who goes beyond an unchanged card.

### Limits

- Lock order: a session may wait for its own card and then for the proof lock, never for another card while it holds either. A claim, resume, scope or receipt that meets a card another session is changing fails at once with `could not obtain lock on row` (`55P03`) and has changed nothing: run it again. A transaction that also changes a card after writing proof breaks that order, and so does one that writes proof after claiming: two such transactions can deadlock. All of them need `READ COMMITTED`.
- `pickup()` does not skip a card whose prerequisite is locked or whose proof is withdrawn while it runs: the whole call fails with `55P03` or `23514`, even if another card was ready. That is not "nothing to pick up"; call it again.
- `pickup()` releases expired leases again inside `claim_work_item`, while it holds its card. A lease expiring in that instant can still deadlock it against another claim, as the functions without this gate can; PostgreSQL aborts one session and a retry works.
- The gate judges the dependencies a card has when work starts. Removing an edge from a `Proposed` or `Blocked` card and then claiming or resuming it passes, and an edge added to `Claimed` work is not judged again. Treat an edit of `dependencies` as a reviewed change.
- Any move from a settled state to an unsettled one counts as rework. A trip such as `Review` to `Blocked` and back spends the accepted scope although no code changed: record a new scope and receipt.
- Some prerequisites cannot be proven, and their implementation dependents stay refused: a `PEWORK-` card with no repository deliverable, a code that is not `PEWORK-<number>` (such as `PEWORK-R7`), free text in `dependencies`, and a scope that only deletes files. Whether such an edge should be removed or replaced by a `PEDEC-` decision is the owner's call, best settled before the migration is applied.
- A receipt says `paired-main/1`: both `origin/main` and `mirror/main` had the scope. If the repositories change roles, that needs a new policy name in the script, the constraint and the predicate. Old receipts keep their meaning, and a receipt under a name the predicate does not know releases nothing.
- The database cannot see git. An accepted commit that changed without a new scope row is not noticed, and **a later revert or replacement on main must be withdrawn by hand**. A revoke row is accepted at any time:

  ```sql
  insert into public.publication_receipts (work_item_code, attempt, status, recorded_by, note)
  values ('PEWORK-1', 2, 'revoked', '<agent uuid>', 'reverted on main by <sha>');
  ```

- Anyone connected as the database owner can record a false row; `recorded_by` is attribution, not authentication. `scripts/publish-main.mjs` does not record or withdraw receipts: it has no King connection and does not know the tickets in a batch. The report's `publicationBlockers` is a copy from the moment of the snapshot.

Rehearse with `PG_BIN=<postgresql 17 bin> node --test scripts/integration/dependency-publication-gate.integration.mjs`, which uses only a temporary local cluster. Roll back with `supabase/rollback/pework_2222_dependency_publication_gate.sql`.

## Edge kinds (the `classification` object)

```json
{ "classification": { "PEWORK-257>PEWORK-85": "decision", "PEWORK-250>PEWORK-251": "related" } }
```

The key is `FROM>TO` and the value one of `hard` (default), `related` (never gates; the publication verdict still covers it), `decision` (must be Done, in both phases), `verification` (gates only the `closure` phase). An unknown kind fails closed to `hard` and is listed in `edgeKindProblems`.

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

Input is `{ "rows": [ { "code": "PEWORK-n", "state": "Proposed", "evidence": "text" } ] }`. Send the evidence text, or a window of it around every hex word, not just the words: the report needs the surrounding text to tell a `.../blob/<sha>/...` base URL from a commit link. (`evidenceWords: [...]` is still accepted for a caller that only has words; such words carry no URL context.) One read-only query makes it, with 90 characters before and 30 after each 9 to 40 character hex word (whole UUIDs are removed by the report itself):

```sql
select json_build_object('rows', json_agg(json_build_object(
  'code', w.code, 'state', w.state,
  'evidence', (select string_agg(m[1], ' ... ') from regexp_matches(coalesce(w.evidence, ''),
      '(.{0,90}[0-9a-fA-F]{9,40}.{0,30})', 'g') m)
) order by w.id)) as snapshot
from work_items w where w.state = 'Proposed' and w.code ~ '^PEWORK-' and w.evidence is not null;
```

Per word: `landed` (an ancestor of `origin/main`; the first merge on the way in is named), `landed-mirror-only` (on `mirror/main` only: a divergence to fix), `on-branch-only`, `not-found`, `not-a-commit`, `ambiguous` (two commits share the abbreviation; never resolved), `not-a-sha` (ten or more digits that no object has, or exactly 32 hex characters that no object has: a CI run id or a Notion id), `inconclusive` (git failed, a ref is missing, or the repository is shallow).

**Ancestry is not attribution.** A row can cite a real, landed commit that does not deliver it: a base it started from, another card's commit, a commit that was later reverted, a SHA inside a blob URL. So each resolved commit also carries an `attribution` for this row's code:

| `attribution.kind` | meaning                                                                                                                         | counts as delivery |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `trailer`          | a `Ticket:` or `Work-Item:` trailer line of the commit names the code (several codes on one line each count)                    | yes                |
| `subject`          | the commit subject names the code, not negated ("Not related to PEWORK-n", "without", "does not touch" do not count)            | yes                |
| `merge-subject`    | the merge that introduced it names the code in its subject (landings are merges named after the card)                           | yes                |
| `other-card`       | the subject names other cards and not this one (`codes` lists them): a wrong-ticket citation                                    | no                 |
| `negated`          | the only mentions of the code in the subject are negated                                                                        | no                 |
| `revert-commit`    | the cited commit is itself a revert                                                                                             | no                 |
| `url-base`         | the word appears only inside a non-commit URL (`/blob/`, `/tree/`, `/compare/`); a `/commit/<sha>` link is an ordinary citation | no                 |
| `none`             | nothing in its message names the row                                                                                            | no                 |

An attributed commit that a later commit on the landing ref reverts (`This reverts commit <sha>`, for the commit or for the merge that brought it in) carries `revertedBy`.

Per row, strongest first: `landed` (a cited word landed on `origin/main` and is attributed and not reverted), `mirror-only` (same, on the mirror only), `reverted` (an attributed commit, cited or found by the card search, was reverted and no surviving one is), `inconclusive`, `possibly-landed` (no cited word delivers it, but a commit on `origin/main` names the code in its subject or a trailer and was not reverted: rebased, squashed or cherry-picked work), `landed-unattributed` (a cited commit is in history but nothing ties it to this row; `reasons` says `unattributed:<kind>`), `not-landed`, `no-candidates`. A mention of the code anywhere else in a commit body is listed under `mentions` and decides nothing. The two signals, ancestry and the code in a message, are reported separately and never merged. `refTips` records the commit each ref pointed at, so the report can be pinned to a state.

What `landed` does not say: that the card's scope still exists on main, that it is wired into production, that it was reviewed, or that CI passed. Those are separate questions this read-only report does not answer. The report is evidence for a human; it never moves a card.

Exit status: 0 complete; 2 usage or an unreadable snapshot (nothing printed); 3 the report was printed but is incomplete (a shallow clone, or a row `inconclusive`): do not read missing evidence as absent. The message search is capped at 50 commits per row; a row that reaches it says `card-search-truncated`. Of the hits it finds, only the newest five commits (and the newest five body mentions) are listed; a row with more says `card-hits-capped`.

Run it where `origin/main` and `mirror/main` exist and the history is complete; in a shallow clone every answer git could give is `inconclusive`.
