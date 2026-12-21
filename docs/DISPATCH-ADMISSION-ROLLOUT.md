# Dispatch admission rollout

The migration in `supabase/migrations/20261215101455_enforce_dispatch_admission.sql` implements database-side admission for King. It is not applied by merging this repository. Deployment changes shared coordination behavior and requires the database and dispatch owners to approve the rollout window and the legacy dispositions.

## Enforcement

Ordinary writes to work items, agents and transition rules serialize on one transaction advisory lock. Claims are checked against the final statement state under READ COMMITTED. The item must be unowned Proposed work with a live lease, a new attempt and an active owner. Every stored dependency must resolve to one Done item. Evidence containing commit-like words requires reconciliation unless the complete, short record matches the validator's closed source-only exception. Stored edges are all treated as hard until King has an authoritative classification representation.

The database records each successful claim in a protected receipt table. Resuming requires that receipt, the same owner and dependencies, an active owner, a live lease and currently satisfied dependencies. Recycled attempts additionally require a protected, owner-reviewed receipt bound to their exact prior attempt, dependencies and evidence. Existing in-progress work is not automatically revoked on agent deactivation or dependency changes. The next admission or resumption is checked. This does not authenticate individual agents sharing a database role or fence later state changes by actor and attempt. Shared connectors can still edit Proposed inputs and agent activity, so their writers must be trusted. The separate landing fence remains necessary.

The global lock favors correctness over write throughput. Transactions must use READ COMMITTED. A transaction that already holds conflicting row locks can deadlock with admission and must retry after rollback. The migration revokes transition-rule writes from shared roles, which may affect existing administrative clients. Verify their usage during preflight. Privileged database owners can change or disable these controls. Shared service roles must not own the protected tables or functions, inherit an owner role, or have a path to disable triggers. Verify actual grants before rollout.

## Preflight

1. Rehearse on an isolated copy of the current King schema and representative data. Check table types, constraints, state rules, trigger ordering, function owners, role membership, RLS and grants. Confirm the application uses READ COMMITTED. The test fixture is a minimal stand-in, not a production schema backup.
2. Run `PG_BIN=/path/to/postgresql-17/bin npm run test:dispatch-db` in a task worktree. This creates a disposable local Unix-socket cluster and never connects to King. Test the actual claim and resume clients against the rehearsal database, including bulk writes and concurrent dependency changes.
3. Inventory all Claimed, In progress, Blocked and Review rows and recycled Proposed rows. For example, the following read-only query gives the review set. Review each row's real ownership, attempt, evidence, dependency state and lease before deciding whether it may resume.

   ```sql
   select code, state, attempt, owner_agent_id, claimed_until, dependencies, evidence
   from public.work_items
   where state in ('Claimed', 'In progress', 'Blocked', 'Review')
      or (state = 'Proposed' and attempt > 0)
   order by code;
   ```

4. Record the approved per-item dispositions and the exact expected values in the change record. Existing rows have no new admission receipt. Do not blanket backfill from event history, assume all Review rows will resume, or reassign work automatically. Reconcile conflicting or incomplete evidence with the owner. Plan for paused claims while dispositions are reviewed.
5. Check role grants and rehearse the rollback. Capture a database backup and export any existing relevant coordination evidence. Use the approved migration path only after the owners approve the schema change and the impact window.

## Legacy and retry dispositions

The migration creates empty protected receipt tables. A database owner can insert a `legacy-reviewed` receipt for a specifically reviewed existing attempt, with a nonempty review note, exact owner and dependencies. A separate `dispatch_retry_receipts` row records the prior attempt, exact current inputs, approving active agent and reason. Issue these only after verifying the named owner's approval outside the shared service-role connection. A retry receipt never clears commit evidence. Use a transaction and an exact code, attempt, owner and input comparison; require exactly one affected row and inspect it before committing. Keep the approved change record and receipts for audit.

For a legacy receipt the owner may use the following parameterized statement in an approved administrative session. Bind every parameter from the reviewed record and check the returned row before committing.

```sql
insert into public.dispatch_claim_admissions
  (work_item_id, attempt, admission_kind, review_note, owner_agent_id, dependencies)
select id, attempt, 'legacy-reviewed', :review_note, owner_agent_id, dependencies
from public.work_items
where code = :code and attempt = :attempt and owner_agent_id = :owner
  and dependencies = :dependencies and evidence is not distinct from :evidence
  and state in ('Claimed', 'In progress', 'Blocked', 'Review')
returning work_item_id, attempt, owner_agent_id;
```

For retries, insert into `dispatch_retry_receipts` with the same exact-input predicate and `state = 'Proposed'`, binding `approved_by` and `reason` to the verified approval. Do not issue a receipt for a missing or inactive approver. Recheck dependencies and reconcile delivery evidence independently.

## Verification and rollback

After an approved deployment, verify trigger presence and grants, then run a controlled eligible and ineligible claim through the supported client. Verify the receipt and rejection, and monitor claim failures, lock waits and deadlocks. Stop rollout on unexpected failures. The migration intentionally rejects legacy resumptions without a reviewed receipt and may hold previously claimable work.

If rollback is approved, pause dispatch, preserve the receipt tables and export their contents, and revert the new triggers and functions in a reviewed transaction in dependency order. Keep the receipt data until the owners have reconciled all attempts made under the new controls. Verify the prior claim behavior and grants on the rehearsal copy first. Removing enforcement reopens the dispatch race, so keep dispatch paused or require an explicit temporary owner procedure until a corrected migration is deployed.

## Intake decisions

The follow-up migration `20261220120000_require_dispatch_intake_decision.sql`
requires a protected owner-reviewed decision for each new claim. Missing,
held, unverified and stale decisions deny pickup. Decisions bind the work
item, title, prior attempt, dependencies and exact evidence. The existing admission
checks still apply. Shared connector roles cannot issue decisions.

Before rollout, the database and dispatch owners must reconcile the intake
inventory, verify imported sources and holds, and record explicit decisions
for the exact inputs. Do not blanket-approve existing rows. Rehearse both
migrations and the operational approval and revocation procedure on an
isolated copy. No migration is deployed by merging this change.

## Pickup skip fencing

The follow-up migration `20261220130000_fence_dispatch_pickup_skip.sql`
requires callers to use `skip_dispatch_pickup(code, agent, attempt)` for a
live Claimed-to-Proposed release. The RPC compares the current owner and
attempt under the admission lock. A stale or repeated request returns false.
Expired-lease recovery remains a separate path. Shared roles cannot write
the transaction-local fence records directly.

Before deployment, update the pickup client to retain the claim attempt and
call the fenced RPC. Rehearse concurrent skips and verify role grants with
the actual connector. The database and dispatch owners must approve rollout.
