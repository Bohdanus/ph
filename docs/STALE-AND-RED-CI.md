# Stale branches and red CI (draft)

Use these read-only tools to prepare a small evidence packet before spending reviewer tokens. The tools do not fetch Git refs, change branches, merge, dispatch CI, or write to King. Refresh refs or download CI evidence separately using the project's usual read-only access. Keep evidence packets out of commits.

## Stale branch archaeology

```sh
node scripts/stale-archaeology.mjs --base origin/main --head task/example --limit 12 > stale.json
```

Use refs already present in a checkout with complete history, preferably pinned SHAs. The tool refuses shallow history. Ancestry can prove that commits are already contained. Git patch equivalence can flag a likely duplicate after a rebase or cherry-pick; it does not prove that the current product behavior is identical. A shared path is a review lead, not a merge-conflict verdict. Review branch-only commits and any incomplete evidence before attempting a landing. The report does not inspect uncommitted changes.

## Red CI triage

Export the GitHub Actions run and the job list for **one exact attempt**, collecting every jobs page.
If you have read access to logs, save each selected job's log as its numeric job ID with a `.log` extension in a local directory.

```sh
repo=Bohdanus/ph
run=50600600285
attempt=1
gh api "repos/$repo/actions/runs/$run/attempts/$attempt" > run.json
gh api --paginate --slurp "repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100" > jobs.json
node scripts/red-ci-triage.mjs --run run.json --jobs jobs.json --jobs-attempt "$attempt" --logs-dir job-logs > red-ci.json
```

Use `--jobs-attempt` only for an export you captured from that exact attempt URL; GitHub can omit the attempt number on individual jobs. Omit `--logs-dir` to see job conclusions without asserting test signatures. Preserve run, attempt and SHA together: a pull request's test merge is not a main push. Distinguish a hard failure, a flaky retry and an absent log or job. Do not retry CI, change assertions or assign root cause based on the summary. Pass `--baseline earlier-triage.json` to compare observed signatures with an earlier report from the same workflow and comparable platforms. A signature absent from incomplete evidence is not proof of a fix.

For a separate tested checkout receipt, add `--tested-receipt receipt.json` only after inspecting
the checkout log or source artifact of the named job. Record `repository`, `runId`, `attempt`, `jobId`,
the full `testedSourceSha`, optional full `workflowSha`, and `source` (`checkout-log` or `artifact-manifest`).
The tool binds the operator-supplied receipt to that job and retains the API head SHA separately.
A missing receipt means the tested checkout is unknown; one job receipt is not a run-wide assertion.
Supplied logs for completed successful jobs can contribute recognized retry flakes. Nonpassing jobs
get the log budget first. An inspected successful log with no recognized flake is recorded as
`no-observed-flakes`. Successful jobs with missing or uninspected logs leave flake coverage partial.

The baseline comparison carries evidence coverage from both runs; unread or missing logs leave absence unverified.

## Optional free-model summary

```sh
node scripts/summarize-project-evidence.mjs --model YOUR_LOCAL_TAG < stale.json
node scripts/summarize-project-evidence.mjs --model YOUR_LOCAL_TAG < red-ci.json
```

Use an already installed Ollama model on loopback. Disable cloud inference on the Ollama server with `OLLAMA_NO_CLOUD=1` and restrict its network egress. This CLI uses one bounded local request, has no hosted or paid fallback, and never gives the model tools. Do not run a forwarding proxy for private evidence. The report checks citation membership, not whether a claim follows from a citation; confirm material facts in Git, Actions and King. Treat both input and output as private and untrusted.

Keep the full deterministic report even if the optional model refuses it. The CLI has separate
48,000-byte caps for the input packet and the final model request (which also includes prompt
and request overhead). A large valid report can exceed either cap; that is a skipped summary,
not a triage failure. To remove only formatting overhead without losing any rows or coverage:

```sh
node -e 'const fs = require("node:fs"); process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(process.argv[1], "utf8"))));' red-ci.json > red-ci.compact.json
wc -c < red-ci.compact.json
node scripts/summarize-project-evidence.mjs --model YOUR_LOCAL_TAG < red-ci.compact.json
```

If either cap is exceeded, use `red-ci.json` directly; do not truncate the JSON or treat omitted
jobs as passed. For a smaller second pass, supply logs only for the selected jobs while still
exporting the complete exact-attempt job list; absent logs remain unknown, not clean.

Try PR CI #565 as a calibration case: a Mac File Open test saw the wrong canvas backing width once and passed on retry. Its test source was unchanged while the PR changed the FilterDialog. A useful summary flags the flake and calls for base-versus-candidate evidence; it does not declare the filter fix responsible or the PR green.

Run the focused checks from the branch:

```sh
node --test scripts/node-tests/stale-archaeology.test.mjs scripts/node-tests/red-ci-triage.test.mjs scripts/node-tests/summarize-project-evidence.test.mjs
```
