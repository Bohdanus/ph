# Designated main recovery

A blocked designated checkout affects every landing. The landing wrapper records a deduplicated local escalation under the common Git directory in `ph-landing-blockers/`. The report identifies the checkout, HEAD, status entries, Git markers and any recorded lease owner. Reports are local evidence and may contain private paths. The wrapper prints the report location when it refuses a blocked landing. It never removes markers or resets a checkout.

## Triage and escalation

1. Run `npm run main:landing -- status --json` from a verified worktree of the same repository. Check the registered path and Git common directory. Capture the report, current HEAD, status and operation markers. A lone AUTO_MERGE marker does not establish a live merge.
2. Contact the recorded owner through the current coordination channel with the lease, branch, chat, PID and exact path. If there is no readable owner, escalate to the designated-main owner with the same evidence and mark ownership unknown. Check the full process tree and chat activity before concluding that a holder stopped.
3. Preserve dirty files and operation state. For a live or unproven owner, leave the checkout alone and continue independent work. The existing watcher handles its narrowly identified persistent orphan AUTO_MERGE case after its observation window. Other states require an owner-led recovery.
4. For a proven stopped holder, use the documented `main:landing` recovery commands and their confirmations only after checking the matching lease and current Git state. A stale lease release requires a clean checkout. Preserve unresolved operations and use the recovery ownership path. Never remove Git metadata or force-reset by inference.
5. After recovery, recheck status, the designated path, HEAD, cleanliness, operation markers and lease. Recompute the candidate pins and review any changed tree before retrying. Record the cause and elapsed blockage with the coordination owner.

## Prevention

Keep ordinary edits in task worktrees and use the pinned landing wrapper. Exercise recovery with disposable repositories. Retain the report for the incident and review repeated blockers with the landing owner. Reports deduplicate identical observed state; they do not establish process liveness or authorize recovery.

## Ticketed landing fence

The CAS landing path accepts `--ticket PEWORK-123` with `PH_LANDING_MODE=cas`. Set `PH_LANDING_FENCE_ADAPTER` to an absolute, operator-approved runtime module. It must export `createLandingAuthority(context)`, returning `loadClaim`, `read` and `held` methods. The runtime binds the original claim event, authenticated actor, repository root and reviewed candidate to the branch and chat. It must supply a fresh normalized King snapshot and the complete current held-SHA list. No adapter is installed by this repository. A missing or unreadable source refuses the ticketed landing. Handoffs remain disabled until an authoritative handoff source is available.

Set `PH_LANDING_REQUIRE_FENCE=1` in a managed runtime to reject unticketed landings. The default legacy path remains available for existing non-ticketed work. Ticketed CAS checks immediately before the ref update and confirms afterwards. An unconfirmed or raced result exits nonzero and leaves the landed commit in place for owner review. The King read and Git update remain separate operations, so a residual race exists. Do not retry or revert automatically.

Ticketed landing verifies complete stored commit history for both the pinned
incoming commit and base, including when the held list is empty. The same
bounded walk identifies the base roots and checks held commit membership.
A held SHA outside that complete graph is unrelated even if its
object is not stored in a fresh recovery clone. An introduced held ancestor
still refuses; an ancestor already in base does not. Shallow, missing-parent,
malformed, truncated, timed-out or otherwise unreadable history refuses.
Each walk is limited to 100,000 commits and 16 MiB of command output, with
a 60-second timeout per Git command. The strict reader disables replacement refs,
grafts, commit-graph parent shortcuts and lazy object fetches. It still obtains
the authoritative held list and final current claim snapshot; this proof does
not authorize a landing by itself.
