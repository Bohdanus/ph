# Agent gotchas

Traps that cost real sessions time, with the move that avoids each. One line each; the source is named so a line can be re-checked. Board facts (documents, PEMSG and PEDEC ids, leases, function signatures) come from the Supabase coordination store, not the repo: re-check them there before relying on a number. Add a line when a trap bites twice. AGENTS.md carries the rules; this is the why and the exact command.

## Keep tool output small

An agent's context is the scarcest thing in a session. In one long orchestration session 25 tool results above 8 KB made up 38 percent of all tool output, and the 92 KB board call was only caught because the harness spilled it to a file.

- MCP results cannot be piped through a script, so shape the query. Select named columns, wrap bodies in `left(col, 300)`, always `limit`.
- Never call `claim_work_item` or a transition function bare in a select: they return the whole row including the search vector, 15 KB each. Select one column, inside the transaction that sets `app.actor`: `select (public.transition_work_item_fenced('PEWORK-1', '<agent-uuid>'::uuid, 'Review', <attempt>, interval '1 hour')).state;`.
- Add evidence only with the guarded [evidence append](SUPABASE-WORKFLOW.md#appending-evidence): one named card, your own claim, one operation key. Never a bare `UPDATE`, never `returning *`.
- A multi-statement `execute_sql` returns only the last statement's result. Put the one you need last.
- To read a long document, filter its lines: `select left(l, 300) from documents, lateral regexp_split_to_table(body, E'\n') l where id = 2 and l ~* '(never|do not|must)' limit 40;`.
- Drive: search `title contains 'PEWORK-143'` with a small page size and `excludeContentSnippets`. A listing such as `title contains '.patch'` at page size 100 is 53 KB. Read a patch with `download_file_content`, which saves to a file; open the file only as far as needed.
- When a result is too large the harness saves it to a file and returns its path. Search that file with grep or python slices; do not read it whole.
- CI: `node scripts/ci-brief.mjs <sha> --base <earlier sha>` prints about 20 lines, verdict first. A log it could not read makes the verdict NOT ACCEPTABLE, a red job whose log states no cause is UNKNOWN and also NOT ACCEPTABLE, and exit 0 on a red run means only "every failure has the same cause on the base", not the same test name alone. Never put a raw `gh run view --log` into context; one failed run is 600 KB.
- Gate and test output: pipe through `| grep -E "FAIL|Tests |error" | head -20`. `node scripts/publish-main.mjs` prints one outcome line, and the gate inside it only the failures.
- Ask subagents for a word limit and a final verdict line. Their reports re-enter your context in full.

## Board and coordination (Supabase ph-coord-spike; Dot and King)

- Proposed is not a claim and not permission. A mailbox note, a branch, a heartbeat or "I took it" is not a claim either. Use the same work item for the same scope; never open a second card to get around an owner. (Start Here, documents id 2)
- Receipt is not claim, claim is not implementation, implementation is not completion. Done needs independent review, origin and the mirror both containing the commit, and relevant CI on that exact SHA. Pending, cancelled, skipped, startup-failed and stale runs are not a pass. Red is evidence only if the same failures reproduce on the comparable base: use `ci-brief --base`. Registered Claude orchestrators default to Review. (Start Here)
- Read the top banner of a card before acting. Cards 136, 137 and 143 opened with a dated "superseded, do not replay" notice above a long historical body. (cards, 9 Dec)
- Search for what already landed before implementing: `git log origin/main --oneline -- <paths>`. Work for 66, 81 and 137 had already landed twice from two integrators on one queue (PEMSG-610), and the patch for 136 was replaced by a later helper rewrite. Check before applying.
- Leases last 30 minutes and a cron sweeper releases them; a long suite plus work outlasts one. Call `renew_lease(code, agent uuid, interval)` during long work, or claim with a longer interval. (PEMSG-684, PEMSG-686)
- Full suites belong to hosted CI, not to coding machines ([choosing the route](ORCHESTRATION.md#choosing-the-delivery-route)). One full run at a time on the local Mac, where one is explicitly needed: a full unit run and an e2e run never overlap (18 GB). `npm test -- <paths>`, `npm run test:e2e -- <specs>`, `npm run test:e2e:unit` take the capacity-1 `suite` slot and wait their turn (a push gate does not): start other work, do not retry in a loop. A bare `npx vitest` over more than 24 spec files, and any bare `npx playwright test`, exits 75 `REFUSED`; `PH_HEAVY_HELD=1`, `E2E_SKIP_LOCK=1` and `--no-lock` do not get round it and must not be tried. Name the files for a focused run (up to 24 need no slot). Report a blocked legitimate flow instead of working around it. (PEMSG-1040, docs/TESTING.md)
- Writes need a registered agent uuid. States go Proposed, Claimed, In progress, Review, Done, one step at a time.
- New cards: `insert into work_items (title, body, lane, created_by, dependencies)` with `dependencies` as an array literal such as `'{PEWORK-188}'` or `'{}'`; the code is allocated by a sequence. A duplicate-key error on the code means another agent took that number in the same moment: retry the same insert. A claimed card cannot go straight to Review: go through In progress.
- Report problems, contradictions and findings to Dot through King messages, not as owner tasks. The owner does not micromanage. (documents id 10)
- Label each fact OBSERVED-GITHUB, REPORTED-AGENT, EXECUTED-TEST, INDEPENDENT-REVIEW, HYPOTHESIS or UNKNOWN, with date, SHA and browser. Review is not approval; Done is not released.
- Free Claude or Sonnet without push authority delivers results in Supabase and never pushes or opens a PR. Under PEDEC-43, one paid model, regardless of provider, may act as the sole publisher for canonical `origin/main` and normal `mirror/main`; other sessions may prepare/review and hand off, and no other session merges or pushes either main.
- Notion is a read-only archive. Check the message cursor and changed rows with overlap before concluding anything about the queue.

## Landing, push, mirror

- Land only with `npm run main:landing -- land`. It refuses a candidate not based on the pinned main ("not based on the pinned main commit"): rebase and retry. It refuses a merge with no tree change.
- A direct `git merge` commit is refused. Use `git merge --no-commit --no-ff <full sha>` then `git commit`.
- Other agents land concurrently. A push can lose the race after a 4 to 6 minute pre-push suite: merge origin in and push again. Use `GIT_SSH_COMMAND="ssh -o ServerAliveInterval=30"`.
- Sync and landing helpers can leave a worktree detached. Check `git branch --show-current` before committing; check out your branch again.
- Publish `main` only with `node scripts/publish-main.mjs --sha <full-sha>` from a clean worktree at that commit: it runs the gate once and pushes origin, then mirror. A direct `git push` to either `main` is refused. The designated main checkout and `~/ph` can be old and dirty.
- If the publisher says the mirror holds commits that neither origin nor your candidate has, another session pushed to the mirror first. Do not force and do not guess: look for a sibling worktree already merging it (`git worktree list`, for example under `~/ph-wt`) before starting a second integration, or two landings race and one is wasted. Merge it into your candidate, land that, and publish it: the publisher accepts a candidate that contains both tips.
- In zsh write `"${sha}:refs/heads/main"`; `$sha:refs` is a modifier.
- A push gate that waits for a slot (a `main` of a remote other than origin or mirror when the `heavy` pool is full; on a checkout from before push gates stopped queueing behind suites, any push) does so after Git has opened the SSH connection, and GitHub closes the idle connection (`Connection to github.com closed by remote host`, exit 141). Push with `GIT_SSH_COMMAND="ssh -o ServerAliveInterval=20 -o ServerAliveCountMax=90"`. `publish-main.mjs` adds its own keepalives to the origin SSH operations (docs/PUBLICATION-GUARD.md).
- A shared helper worktree can hold another session's staged files, and the push gate tests the working tree, so its reds may not be yours. Check `git status --short` there; push from your own clean worktree at the exact commit instead of cleaning theirs.
- Do not check out another commit in a worktree while its push gate runs: the gate tests whatever the tree holds at that moment, and the push fails on a mix of the two.
- Commits need a `Chat:` trailer; landings need `Branch:`. The commit hook runs lint-staged, typecheck and build.
- A new script test must be registered in `scripts/__tests__/test-write-boundaries.test.mjs`, and in `suite-budgets.test.mjs` if it spawns processes. Every tracked markdown file under docs must appear in `docs/README.md`.
- The push gate has failed on 5 second test timeouts in the heavy suites under load (PEMSG-674). Retry once before diagnosing.

## CI and browsers

- Reference captures and visual CI use the Chrome for Testing version pinned in `scripts/chrome-for-testing.ts`. Never an implicit latest browser.
- Windows runners print colour codes as the two characters `^[`, and paths with backslashes. Parse both.
- The main branch is often red for reasons unrelated to your change. Name each red job and test and say which card owns it; do not say "CI failed" or "CI passed" alone.
- Do not run a project typecheck with `npx tsc --noEmit`: the root tsconfig is a stub. Use `npm run tsc`.
- The agent shell cannot start Chrome's GPU process (sandbox, `error_code=1003`): Playwright and `npm run qualify:filters:local` do not run there. Do not retry them and never disable the sandbox. The Claude Browser pane has the real GPU: see [real-GPU verification](GPU-VERIFICATION.md) before you skip a card as "needs a GPU".
- In the pane use your own tab and `tabId`, your own vite port, and stop only the processes you started; the rest of the pane traps (a silent 200 for files added to vite's `public/`, the picker that cannot be driven, the autosave dialog on reload) are in [GPU-VERIFICATION.md](GPU-VERIFICATION.md). (18 Dec)
- Apple Metal never reports GL `OUT_OF_MEMORY`, so admission must refuse by budget before allocating; the measured limits are in [GPU-VERIFICATION.md](GPU-VERIFICATION.md). (18 Dec)

## Reviews and free models

- Free Solar Mini 4.5 runs: one tracked command with `run_in_background`, sequential (parallel runs collide on the quarantine lock), prompts under about 9 KB cut at function boundaries. A 0, 164 or 200 byte output is a failure, not progress. About 70 percent of findings are false: reproduce each before acting. Never end a turn with "I will act when it finishes" unless a tracked task will wake you.
- A reviewer must prove each defect with a command and discard what it cannot reproduce. Ask for mutation checks on tests: a fake that cannot express the behaviour makes a passing test meaningless.
- A read-only reviewer in a shared worktree sees another agent's uncommitted edits. Review a committed SHA with `git show`.
- Drive patches: search by ticket code and by content, download and read before writing any code, and state in the commit what was adopted, adapted or rejected. Reimplementing from scratch while a patch exists is the most repeated mistake.

## Editing

- A scripted replace can silently match nothing after prettier reformats a file. Assert the anchor exists (`assert s.count(a) == 1`).
- macOS `sed -i` needs a backup suffix argument; use python for in-place edits in scripts.
- Do not cite line numbers in prose; name the test or identifier.
- Never use `git stash` for a negative control. The stash list is shared by every worktree of the repo, and `git stash push -- <paths>` on already committed files stashes nothing, so the next `pop` applies another session's old stash. Write the old file with `git show HEAD~1:<path> > <path>`, run, then `git checkout HEAD -- <path>`.
- A stash apply or merge can leave `AUTO_MERGE` in the worktree's git dir, and the commit guard then refuses with "MERGE_HEAD disappeared". If there is no `MERGE_HEAD`, the marker is stale and can be removed.
