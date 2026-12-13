# Brief: Review dossier S0 (offline, read-only Git facts for a merge or review)

- Work item: PEWORK-230 (King document 20 stage R3; document 19 R2 section C, oracles D01 to D04 and D09). The optional stages S1 (King and test-inventory enrichment) and S2 (one free-model recipe) are not built and are not needed by S0.
- Status: Draft for review. Nothing consumes it yet: `.skills/merge-preparation-research.md` is unchanged, as the contract asks, until this implementation has been reviewed and the economic gate has been measured.
- Code: `scripts/lib/review-dossier.mjs`, command line `scripts/review-dossier.mjs`; tests in `scripts/__tests__/review-dossier.test.mjs`.
- Not measured: D09, the economic gate (at least 50 percent fewer paid preparation bytes and at least 30 percent less active preparation and review time on six historical cases). That needs a baseline of what a strong agent spent on those cases, which this change does not have. The module is the deterministic half of that comparison, not the comparison.

## What it does

Given a repository, a full base commit id and a full candidate commit id, it reads committed objects and writes down:

- both ids, both tree ids, the object format, the merge base(s), how many commits each side has that the other lacks, and the relation that follows (`diverged`, `candidate-is-ancestor-of-base`, `base-is-ancestor-of-candidate`, `same-commit`);
- two complete file inventories. The feature delta is merge base to candidate; the tip delta is base tree to candidate tree. They are kept apart because a base that has moved on (or reverted something) makes the tip delta list files the candidate never touched, and reading that list as the candidate's edit is the false deletion claim oracle D01 is about;
- for each entry: status, rename score, old and new mode, old and new object id, added and deleted line counts (or binary), and the path as exact bytes;
- every risk with its count and up to three exact sample paths, and every hold with its code.

It never says a change landed, survives, is wired, is complete, passes a test or is safe to merge. `inference` in every output says so in words, and nothing in the output is named after such a claim.

## Decisions

**1. Only committed objects, only read-only git.** `runGit` refuses any subcommand outside `cat-file`, `config` (only as `config --null --get-regexp <pattern>`), `diff-tree`, `for-each-ref`, `merge-base`, `rev-list` and `rev-parse`. No working tree, index, status, fetch or `merge-tree` (which writes objects). A test snapshots every file of a repository, working tree and index included, before and after, and requires equality; a second test shows the snapshot helper would see a write.

**2. The environment is rebuilt, not inherited.** `PATH` and the temp variables are copied; everything else is set: no system or global configuration, no optional locks, no replace objects, no lazy fetch, no terminal prompt. A spy `git` dumps its environment and the test requires that `GIT_EXTERNAL_DIFF`, `GIT_DIR`, `GIT_CONFIG_COUNT`, `GIT_SSH_COMMAND`, a proxy and an agent socket set in the parent are absent.

**3. No program named by the repository's configuration runs.** The diffs are plumbing with `--no-ext-diff --no-textconv`, run on two commits, so no working tree is read. A fixture repository is configured with an external diff, a textconv, a filter, a merge driver, an fsmonitor and a pager, all pointing at a script that appends to a marker file; the control shows that git's own `diff --ext-diff` does run it there, and the dossier does not.

**4. Object ids are validated before any process starts.** A full lowercase hex id of 40 or 64 digits, both of the same length. A name, an abbreviation, an uppercase id, an expression such as `<id>^{tree}` or `<id>~1`, and anything that starts with a dash are refused with `DossierInputError`; the test records every started command and requires there were none. Arguments are an array with `shell: false`.

**5. Paths are bytes, parsed by position.** `diff-tree -z` output is split on NUL and read by the shape of its record: the meta record fixes how many path tokens follow, so a path that starts with a colon or looks like a raw diff line is one path. Numstat is split at its first two tabs only. A path that is valid UTF-8 is kept as text; any other is base64 with `enc: 'b64'`, and the bytes come back exactly. The fixture holds a tab, a newline, a non-ASCII name, bytes that are not UTF-8, a raw-line lookalike, and option- and command-shaped names, built with plumbing so no filesystem has to accept them.

**6. Unsupported is a hold or unknown, never a guess.** A repository fact that could not be read (shallow, partial clone, replace refs, grafts file) is `null` in the output, with a hold, and never `false` or `0`. A shallow repository (the tip delta is still exact; the graph and the feature delta are unknown), a partial clone, an object that is missing or not a commit, an incomplete graph, a different object format, a git that does not start, a command that times out and output over the cap each give `status: hold` with a code and no list that looks complete. Several merge bases give an ambiguous feature delta that lists all of them and picks none; no merge base says so. Replacement refs are ignored (the real objects are read) and reported as a risk, with a control showing git itself would have used the replacement.

**7. The semantic digest is a function of the inputs and nothing else.** SHA-256 of the canonical JSON (sorted keys, no whitespace) of `semantic`: ids, trees, graph facts, both inventories, scope, risks, holds and the classifier version. `generatedAt` is outside it and stderr diagnostics are outside it. The digest changes with the base, the candidate, any blob, the scope manifest and the classifier version, and not with the clock. Ids and one digest are pinned in the tests, because the fixtures use fixed identities and dates.

**8. A cached manifest is accepted only on four checks.** The schema, the classifier version, a digest equal to the digest of its own semantic fields (an edited file fails), and the expected base, candidate and scope digest. A manifest re-signed after an edit still fails the inputs check.

**9. The summary has a hard cap, and a mandatory part that cannot be cut.** At most 8192 serialized bytes. Identity, graph, counts, every risk with its sample paths, every hold and the scope result are mandatory and exact. Entries are added in manifest order while they fit; the rest are counted in `omitted` with `expand`, the name, size, SHA-256 and digest of `manifest.json`. If the mandatory part alone exceeds the cap the summary is a hold that names every risk code, the entry counts and the same pointer. Three sample paths of 2900 bytes each demonstrate it.

**10. Categories are hints.** `classifyPath` gives a count by first matching rule (dependency, workflow, hook, config, test, docs, source, script, other, or undecodable). Gate, config and dependency changes and deleted tests are risks to read; nothing treats a category as approval. Changing a rule means raising `CLASSIFIER_VERSION`, which invalidates cached manifests.

## Output

`node scripts/review-dossier.mjs --repo <path> --base <id> --candidate <id> --out <new-dir> [--scope <file>] [--timeout-ms <n>] [--max-output-bytes <n>]` writes `manifest.json` and `summary.json` with exclusive create into a directory that must not exist or must be empty, and prints the summary. Exit 0 complete, 3 hold, 2 a mistake in the call. A scope file is `{ "paths": [ "src/file.ts", "docs/" ] }`: an exact path or a directory prefix with a trailing slash; every touched path (a rename's old path too) outside it is a `scope-mismatch` risk.

Risk codes, per delta where it applies: `binary-files`, `mode-changes`, `type-changes`, `symlinks`, `submodules`, `renames-or-copies`, `deleted-files`, `non-utf8-paths`, `control-character-paths`, `touches-gate-or-config`, `touches-dependencies`, `deleted-tests`, `rename-detection-skipped`, `empty-feature-delta`, `tip-only-paths`; and `replace-refs`, `grafts-file`, `multiple-merge-bases`, `no-merge-base`, `scope-mismatch`. Hold codes: `shallow-repository`, `shallow-unknown`, `partial-clone`, `partial-clone-unknown`, `replace-refs-unknown`, `grafts-unknown`, `object-missing`, `not-a-commit`, `graph-incomplete`, `object-format-mismatch`, `not-a-repository`, `git-unavailable`, `git-timeout`, `output-cap`, `git-failed`, `inventory-mismatch`, `scope-not-evaluated`.

## Known limits

- Grafts are detected by the presence of `info/grafts`, as a risk. Whether this git still reads that file was not established here; with replace objects disabled it should not.
- Rename detection uses git's default limit; when git says it skipped exact detection the risk `rename-detection-skipped` is raised, and the entries are then adds and deletes, which is still exact.
- The numstat call reads blob contents (to tell binary from text), so a repository with very large blobs costs time; the per-command timeout and output cap turn that into a hold.
- `core.fsmonitor` and the pager are neutralized by flag, and the global and system configuration are not read, but a repository's own local configuration is: the module does not claim to be safe to run on a repository whose configuration is hostile beyond what the fixture above exercises. The contract says the input is an approved snapshot.
- Windows: the process-environment, spy-git, timeout and helper-script tests are skipped there (they need a POSIX shell); the rest run.
- No pinned historical demonstration is in the tests, because a CI clone can be shallow. The demonstration is recorded in the work item: the PEWORK-102 landing, base `d96cb0212bf0a4673ec9ea85e94c1a9e0ec93b7a`, candidate `81511d944cecf785ae3e1d88809a1af8779ec910`.

## What is not done

The economic gate (D09), any consumption by the merge-preparation skill, S1 and S2, and an independent review beyond the one recorded in the work item.
