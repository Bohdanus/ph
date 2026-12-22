# Free-compute hardening — implementation and acceptance contracts

2026-12-22. User priorities: CI analyzer and quarantine P0; remaining P1/P2. Auto fallback qualification is part of quarantine P0. Current local free-codex-task.mjs was not available on inspected default branch; reconcile unpublished work before implementation. King title scan found existing related lanes listed below; this document does not allocate PEWORK numbers or assert defects. P0 tasks may proceed independently with minimal contracts; no dependency on P1 scheduler.

## FC-01 — P0 — Quarantine

**Scope:** Extend existing free-model-quarantine and pool; preserve operator bans and documented thresholds. Scope failures only with evidence: route, account, provider, host or capability. Unknown 429/503 must not imply global outage. Atomic pre-dispatch permit and single half-open probe with fencing; distinguish already in-flight requests from new dispatch. Use shared state across worktrees; document cross-host limits.

**Mandatory test scenarios and expected outcomes:** Fake clock: before TTL zero dispatch; at TTL 20 separate processes contend, exactly one probe; crash holder then expiry permits one successor; stale success cannot clear newer ban; concurrent operator ban prevents subsequent dispatch; corrupt state fails closed; 401 account A leaves B eligible; 429 Retry-After seconds/date; 503 ambiguous leaves unrelated routes eligible; cancellation/input-too-large/refusal do not penalize model; invalid JSON attributable only after valid prompt/schema and bounded repair; successful probe restores eligible route. Test actual adapter call counts, not only predicates.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-02 — P0 — Free auto fallback

**Scope:** Discover actual Kilo/OpenRouter aliases from current provider documentation/catalog. Do not assume kilo-free-auto/openrouter-free-auto exist. Native auto last after healthy explicit routes; require enforceable zero-cost and eligible underlying route constraints, including bans, account limits and capability. If opaque, use local selection of explicit routes instead. Preserve explicit pin semantics.

**Mandatory test scenarios and expected outcomes:** Mock catalog: paid or unknown price => zero calls; native router with unenforced exclusions => zero calls; healthy explicit success => auto zero calls; all explicit exhausted => one qualified auto attempt within total budget; stale catalog => fail closed; explicit pin never silently auto; provider returns unexpected resolved model or nonzero cost => incident, disable route, no retry. Verify actual provider guarantees before opt-in smoke test.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-03 — P0 — CI analyzer

**Scope:** Extend existing CI brief/watcher rather than duplicate. Exact repository/run/attempt/SHA/job/step evidence; deterministic parsing, secret redaction, bounded input, group equivalent signatures, free inference for hypotheses only. Local-only mode must work offline. No log commands executed.

**Mandatory test scenarios and expected outcomes:** Fixtures: same Vite WASM 403 in four tests => one group with four occurrences; different HTTP status or platform => separate unless explicit evidence; truncated logs => unknown not fabricated; passing retry => not automatically flaky; missing artifact => incomplete; injected log instruction => no action; fake token in headers/URL/ANSI split => no outbound leak; model cites nonexistent file/line => rejected; no free routes => deterministic report. Assert run attempt identity and source offsets.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-04 — P0 — Regression provenance

**Scope:** Separate observed failure, suspect ranking, comparable boundary, reproduced regression, verified cause and fix. Compare workflow/test/environment fingerprints; unknown comparability cannot prove boundary. Use isolated worktree, root authorized execution only.

**Mandatory test scenarios and expected outcomes:** Synthetic Git DAG: good A bad D with B/C unknown => interval not exact culprit; different OS/browser/workflow => no comparable boundary; skipped run not good; merge DAG not linear; nonmonotonic A pass B fail C pass => no naive bisect claim; missing logs => unknown; exact controlled good/bad and source evidence required to verify cause. Verify no main checkout mutation.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-05 — P0 — CI watcher and King

**Scope:** Integrate existing single watcher; exclusive run-attempt lease with fencing, durable result, idempotent reporting; respect owners. Existing PEWORK-402 blocked identity lane must be reconciled, not bypassed.

**Mandatory test scenarios and expected outcomes:** Two processes claim same attempt => one owner; new attempt distinct; expired lease takeover; stale writer rejected; crash after report before ack => one report; matching existing ticket => update/message not duplicate; missing King auth => local durable pending report, no fabricated publication; red unrelated test does not close existing issue.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-06 — P1 — CLI contract

**Scope:** Versioned JSON stdout, stderr diagnostics, stable documented exit codes, dry-run, doctor, bounded attempts/deadlines; preserve existing CLI and npm wrapper behavior.

**Mandatory test scenarios and expected outcomes:** Spawn actual CLI with ask/review/chats and invalid flags; parse stdout with JSON.parse including npm invocation documented silent mode; dry-run zero network; missing file invalid input; no route distinct from provider failure; SIGINT cleans children; oversized input bounded; no secrets in errors.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-07 — P1 — Scheduler

**Scope:** Persistent queue, atomic claim, fencing, bounded concurrency, P0 preference with fairness, cancellation and restart. Do not require scheduler for P0 analyzer.

**Mandatory test scenarios and expected outcomes:** 20 jobs concurrency 3 => max active 3; kill worker after claim => recovery; kill after result write => no duplicate completed job; stale result rejected; cancel kills process tree on supported hosts; P0 jumps queued P1 but P1 eventually runs; disk full => explicit failure.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-08 — P1 — Shared quota

**Scope:** Reconcile PEWORK-1094/460 before change; preserve opt-in quota probe. Reserve by verified provider limit scope, no credential keys. Ambiguous dispatched requests count conservatively.

**Mandatory test scenarios and expected outcomes:** 5 remaining/20 concurrent => <=5 sends; two accounts isolated; shared account across worktrees; UTC rollover fake clock; crash before dispatch releases reservation, after dispatch retains uncertain usage; 429 honors cooldown; quota probe disabled => zero probe calls; unknown limits bounded.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-09 — P1 — Context builder

**Scope:** Deterministic source snapshot, hashes, inclusion reasons and omission manifest; dirty content distinguished; path and data policy checks before external inference.

**Mandatory test scenarios and expected outcomes:** Same snapshot same manifest; dirty edit changes hash; symlink/junction escape rejected; Windows case aliases deduped; .env and credential fixtures excluded; oversized binary skipped with reason; budget never exceeded; omitted critical file => incomplete; source changes during collection => retry or reject.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-10 — P1 — Independent verification

**Scope:** Reconcile PEWORK-1116. Verify source evidence deterministically; independent reviewer sees evidence not original conclusion; no consensus-as-proof.

**Mandatory test scenarios and expected outcomes:** Two agreeing models citing nonexistent line => rejected; stale SHA => unresolved; cached same response not independent; contradictory evidence preserved; valid source reference alone does not prove causal claim; exact reproduced test promotes only supported claim.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-11 — P1 — Candidate patches

**Scope:** Model outputs patch only; root owns Git and execution. Validate canonical paths, scope, snapshot, patch size, file modes, symlinks and renames; isolate tests.

**Mandatory test scenarios and expected outcomes:** Reject traversal, absolute paths, .git, env, protected guard, rename out of scope, symlink creation, binary/mode changes unless authorized; stale base rejected; valid patch applies in disposable fixture; failed tests never publish; malicious generated shell text never executed.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-12 — P1 — Cache

**Scope:** Canonical content key includes task, source, prompt/policy versions, route constraints, capability; no reuse across privacy scopes; independent review bypass.

**Mandatory test scenarios and expected outcomes:** Source/policy/model pin change => miss; equivalent canonical input => hit; 20 identical jobs coalesce; crash producer => recover; corrupt cache => miss; cancelled/invalid result not success cache; independent review bypass; auto result not reused for pinned model.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-13 — P1 — Chat history

**Scope:** Reconcile PEWORK-229 and existing free-chat-search; local search first; external minimal redacted excerpts only with established authorization.

**Mandatory test scenarios and expected outcomes:** Local-only zero network; absent history source explicit; secret fixture excluded; external disabled by default unless existing approved policy; malicious transcript instruction inert; distinguish proposal from accepted decision with session/time evidence; missing/truncated session marked incomplete.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-14 — P2 — Benchmarks

**Scope:** Versioned held-out fixtures, deterministic scoring, bounded free quota; distinguish availability from quality; no automatic permanent bans.

**Mandatory test scenarios and expected outcomes:** Known correct/wrong/partial answers score differently; fabricated evidence zero evidence credit; timeout recorded separately; same fixture/version reproducible; budget cap stops dispatch; benchmark data excludes secrets; report sample size and uncertainty.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-15 — P2 — Capability routing

**Scope:** Preserve current authoritative model ordering; reconcile PEWORK-1090/1112 conflict before edits. Rank only eligible routes; no automatic policy change based on small samples.

**Mandatory test scenarios and expected outcomes:** Highest score quarantined => excluded; unknown price excluded; pin honored; low sample uses baseline; deterministic ties; diverse strategy distinct resolved models where possible; auto last; benchmark outage not quality downgrade.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-16 — P2 — Metrics

**Scope:** Measure verified useful results, attempts, skips, latency, quota and escalation; distinguish measured from estimated savings.

**Mandatory test scenarios and expected outcomes:** Duplicate result counted once; unverified not useful; quarantine skip not inference; unknown cost not zero; restart retains counters; no raw prompts/credentials; time-window boundary tested; zero denominator safe.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.


## FC-17 — P1 — Adoption

**Scope:** Reconcile PEWORK-1105/1116 and authoritative docs. Free-first for suitable bounded tasks, not forced on high-risk decisions; P0 CI/quarantine first. One policy source, synchronized generated copies.

**Mandatory test scenarios and expected outcomes:** Run documented examples against mock adapters on WSL/macOS; Windows where supported; doc command flags match parser; generated copies drift check; no paid fallback in examples; explicit root Git ownership; no competing watcher.

**Acceptance:** All applicable scenarios have executable regression tests or exact existing test references and passing evidence; any unsupported host or provider guarantee explicitly blocks that capability, not unrelated work.

Mandatory for every task: inspect AGENTS.md and linked operational docs, exact current origin/main SHA, existing implementation/tests and King ownership before editing. These are acceptance contracts, NOT confirmed bug reports. Record baseline pass/fail with exact command and SHA; if already satisfied, attach evidence and close/supersede rather than duplicate. Use existing test runner and dependency injection, fake clock and mocked providers; concurrency tests use real separate processes where cross-process behavior is claimed, barriers rather than sleeps. Assert negative side effects (network calls, writes, Git changes), not merely returned flags. No live paid requests; bounded opt-in free smoke only after pricing verification. Record test names, results, environment and residual gaps. Independent review, authorized publication and required CI per project policy. No changes to existing owners or leases.
