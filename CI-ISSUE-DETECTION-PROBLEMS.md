# CI Issue Detection - Open Problems

Current behavior is described in [`CI-ISSUE-DETECTION.md`](CI-ISSUE-DETECTION.md). These are the
remaining verified gaps in detecting, attributing, and resolving post-merge CI failures.

## Attribution and reproduction

### 1. The workflow has no authenticated push-before boundary

The `workflow_run` payload identifies the failed run, attempt, branch, and head SHA, but this
analyzer does not receive a verified push-before SHA. It records bounded local commit IDs and
parents for a head reachable from the trusted checkout, then marks the push range `unknown` and
does not bisect. Do not infer the boundary from the first parent. A future source for the boundary
must handle reruns, force pushes, multiple pushes before analysis, shallow or missing history, and
workflow changes before it can enable automatic attribution.

### 2. A passing local baseline is not proof that the failed CI job was green there

Manual bisect validates that the selected reproduction passes at the supplied good endpoint and
matches the failure text at the bad endpoint. It does not prove that the same workflow, job, runner,
and step passed at the good endpoint. A report therefore attributes only the selected local
predicate and range, not necessarily every failure from the source run.

### 3. Failure-to-test selection is manual

The analyzer captures failed jobs, unsuccessful steps, log excerpts, and matching Playwright
artifacts, but it does not reliably convert a CI failure into a local reproduction command and
literal failure signature. A human must select and validate both before any bisect can run.

### 4. Historical test environments are not reconstructed per commit

The selected command runs in a disposable clone, but the analyzer does not rebuild each commit's
dependencies, browsers, operating system, environment variables, or generated assets. The clone
may reuse the current checkout's `node_modules`. A dependency, runner, or setup change in the range
can make the reproduction incomparable across commits.

## Monitoring and evidence retention

### 5. Detailed failure evidence has fixed best-effort bounds

The analyzer captures logs for at most 20 unsuccessful jobs, reads at most 8 MiB per job, and
stores an excerpt of at most 4,000 characters per job. GitHub API output is capped at 2 MiB. A
deterministic API response overflow is not retried; transient failures receive bounded retries. The
workflow preserves a small exact-run receipt when analysis output is missing or invalid, and the
post-checkout-attempt shell receipt records checkout failure without repository code. Evidence beyond these
bounds or a workflow that never reaches artifact upload is not retained by this observer.

### 6. There is no independent check that every failed CI run produced an artifact

The observer relies on GitHub's `workflow_run` delivery and its own job finishing. There is no
separate reconciliation job that compares failed CI runs against completed analysis artifacts and
alerts when the observer was not triggered, was cancelled, or could not upload its receipt.

### 7. There is no long-term failure and outcome record

The workflow uploads a 30-day artifact and writes a GitHub job summary. It does not persist run,
attempt, failure signature, diagnosis, repair, and post-fix verification in a durable tracker. It
cannot group recurring failures or confirm that a change cleared the issue.

### 8. Detection does not assign or verify a code fix

The workflow reports failures but does not open or assign an owned repair task, implement a fix,
run a failure-specific regression check, or verify a later pipeline run. Keep diagnosis, reviewed
code changes, and post-fix verification linked if this machinery is extended into a repair loop.
