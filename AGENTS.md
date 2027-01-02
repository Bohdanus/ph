# Repository instructions

Photo Editor is a Photoshop clone; toolbar fidelity is required.

## Start here

- Start with the task, the scoped Git state, and the affected source and tests. Git governs code; Supabase coordinates work; Notion is historical.
- Do not read `HANDOFF.md`, `docs/ORCHESTRATION.md` or the docs index in full by default. Search [HANDOFF.md](HANDOFF.md) for the area, path or heading you are changing and read only the matching sections.
- Check branches and history for overlap before coding. For a named ticket, confirm eligibility, owner, and dependencies; coordinate with owners when work overlaps. Code prerequisites count only once published (Done, Review or a merged mirror PR does not show it). Confirm them before claiming a named card; pickup claims before it returns the code (until PEWORK-2222 is deployed), so there confirm before editing, and release the card, keeping its attempt, if one is unpublished. For duplicate work, compare source, tests, and behavior; combine the best verified parts and cross-review the reconciliation.
- Before changing source for a claimed King ticket, read that exact current row through the supported King connection. Read its complete body and evidence, state, owner, attempt, lease and dependencies. Pickup can return only part of the body and evidence, so a pickup summary or `king:landed` result does not supply the full requirements. Confirm the claim and lease still belong to this session. Repeat the read if ownership, attempt or the row version changes. If the complete row or current claim cannot be verified, stop that ticket and record the blocker.
- Use Supabase for named task/message reads and necessary claim/start, ownership, status, evidence, handoff, blocker, or registration work. Never list projects/tables or run exploratory SQL at startup or while implementing. Request only needed rows/fields; resume repository work before a fourth consecutive Supabase call. Limit SQL responses over 5 KB to one per implementation session, except complete reads of the currently claimed ticket and explicit record-update work. See [Supabase workflow](docs/SUPABASE-WORKFLOW.md).
- For King coordination, use this chat's verified registration. The [host-native chat ID](docs/CHAT-ID.md) is distinct; use it in commit trailers and landing leases.
- For durable-state or replay changes, read the relevant [architecture](docs/ARCHITECTURE.md) sections and `HANDOFF.md` entries.

## Read for your role

- **Implementer:** this file, the task, and the code and tests you touch; other docs by named section when their subject comes up.
- **Review child (read-only):** the parent's pinned diff, tests and contract, and the matching [code review](docs/CODE-REVIEW.md) checklist.
- **Agent taking over a pull request's review:** the same, then fix your own confirmed finding on that pull request (see Delivery).
- [Model guidance](MODELS.md): only when routing work to a model.

## Work safely

- Use WSL and an isolated task worktree. Preserve dirty or unowned worktrees and keep one writer. See [WSL setup](docs/WSL-SETUP.md) and [orchestration](docs/ORCHESTRATION.md).
- `origin/main` is canonical; `mirror/main` follows accepted origin work. Check landing status and scoped repository state; use the guarded [main landing and publisher](docs/PUBLICATION-GUARD.md). Never update main directly, force-push, or bypass a gate.
- The formatted `board_post` limit is 4096 bytes; budget 3800 ASCII characters or 1200 when non-ASCII may appear. See [orchestration](docs/ORCHESTRATION.md).
- Follow [review](docs/CODE-REVIEW.md) guidance. A review child stays read-only; run mutation checks only through `runInFixture` after verifying isolation. See the [review controller](docs/REVIEW-CONTROLLER.md#mutation-isolation-incident-1538).

## Product and validation

- Product invariants and durable history are in [device support](docs/DEVICE-SUPPORT.md), [architecture](docs/ARCHITECTURE.md) and [HANDOFF.md](HANDOFF.md): read the sections that cover your change. Keep pixel-substitution tools separate from paint tools. Document-visible changes need one titled, replayable history entry.
- Run applicable checks from [testing](docs/TESTING.md) and [E2E fixtures](e2e/README.md); preserve console, theme, and publication gates.
- Keep line-number citations out of prose and human-written source/config/markup comments; see [documentation guidance](docs/DOCUMENTATION.md).
- Look other guidance up in the [docs index](docs/README.md); it is not required reading.

## Delivery

Choose delivery by the meaningful test effort and risk. Run only a small focused relevant local test set; do not run the whole unit, E2E, performance or broad integration suites on coding machines. Small, confident, low-risk changes may use the existing guarded local landing/publisher after an independent review of the exact candidate and focused tests. Larger, risky, cross-cutting changes or changes requiring broad qualification use a dedicated PR against mirror main; let hosted PR CI run the full enabled pipeline and have the exact reviewed candidate and required checks pass before safe publication. Reuse an existing PR for the same scope. Do not equate mirror-only PR merge with canonical delivery. After pushing the exact candidate and passing its focused checks, record the PR with its exact head and tree and release the writer claim: the author waits for neither review nor CI (PEDEC-52/57). Then, and at every safe checkpoint, weigh actionable review, same-PR repair and qualified publication against eligible implementation before picking: delivery is an implementation agent's work too. See [the delivery checkpoint](docs/ORCHESTRATION.md#delivery-checkpoint). Independent review decides implementation Done; record CI and publication separately. A reviewer who fixes a confirmed finding updates the same PR under an exclusive claim of that head, and another independent review covers the change. No routine tool grants that claim yet: without it, record the custody blocker and take the next task; never take the branch over by hand. If unsure which route a change needs, open a PR; a change kept waiting in the local landing or test queue moves to the PR route too. See [choosing the route](docs/ORCHESTRATION.md#choosing-the-delivery-route).

## Completion

Implementation is Done when the exact pull request against `main` on the mirror has been independently reviewed, material findings are resolved or explicitly dispositioned, and a focused relevant test set passes: the tests of the changed files, type check, lint, and the browser spec when the change is on screen. A small, confident change taken through the guarded local route needs no pull request: the exact reviewed candidate and its focused checks take that place. Record the candidate SHA and tree, the review and focused results, and what was not run. Do not wait merely for hosted CI, the full suites, landing or publication to mark implementation Done. Record publication and named CI separately. Code and implementation prerequisites are satisfied only by verified publication of the required scope to canonical origin and the mirror, not by Done, Review, or an open or merged mirror pull request. Preserve risk-specific safety, activation and required CI gates, protected serial paired delivery and all existing publication safeguards.

Merged work still publishes through the [publication guide](docs/PUBLICATION-GUARD.md); attribute a CI failure with `node scripts/ci-brief.mjs <sha> --base <base-sha>`.
