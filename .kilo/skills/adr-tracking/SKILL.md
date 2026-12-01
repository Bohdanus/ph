---
name: adr-tracking
description: Create, update, and supersede architecture decision records using repository evidence and explicit decision authority.
---

# ADR Tracking

Use this procedure when the operator asks to record or change an architectural
decision. ADRs document decisions; they do not grant approval or replace the
repository's product, architecture, or Photoshop requirements.

## Source of truth

- The canonical ADR directory is `docs/adr/`. Find the current documents and their
  index entries in `docs/README.md`.
- Read `docs/DOCUMENTATION.md` for document precedence and ownership. Follow
  `AGENTS.md` and applicable implementation procedures as well.
- Treat an operator decision as binding only when the operator's wording or a
  maintained, explicit record supports it. A model's summary, inference, commit
  title, or another ADR's unsupported assertion is not approval.
- Verify claims about current code, tests, user-visible behavior, baseline commits,
  and existing ADR status directly against the named source. Do not copy stale maps,
  guessed commit hashes, chat IDs, filesystem paths, or unverified rulings.

## Before editing

1. Work in the task worktree created by `npm run task:start`; verify its absolute
   path and Git metadata before any Git operation.
2. Read the current `docs/adr/` documents and search the repository for the decision
   topic, existing rulings, supersession links, and implementation references.
3. Establish whether the request is to propose, accept, revise, or supersede a
   decision. If the authority or intended status is unclear, record a proposal or
   ask for clarification; do not promote an agent recommendation to an accepted
   decision.
4. Record a baseline SHA only if that exact revision was inspected. Clearly
   distinguish observed facts from assumptions and open questions.

## Create or revise an ADR

Follow the structure and terminology of the current ADRs rather than imposing a
second template. A useful record normally states:

- status and date;
- inspected baseline and scope;
- the decision, with its decision authority;
- verified context and rationale;
- consequences, including what is explicitly out of scope;
- conditions that would justify reconsideration.

Use stable file and symbol references instead of line numbers. Cite primary sources
for externally defined behavior. For Photoshop UX or non-trivial algorithms, follow
the repository's primary-source research procedure; do not treat local behavior as
proof of Photoshop behavior.

When superseding a decision, update the prior ADR's status and link the replacement
in both directions. Preserve the history and explain which statements remain valid.
Do not silently rewrite an accepted decision or imply that an implementation was
landed just because a proposal or branch says it was.

Add or update the appropriate row in `docs/README.md` in the same change. Do not
edit generated documentation. Run the focused documentation-index test:

If dependencies are missing, follow the dependency setup in `docs/ORCHESTRATION.md`
from this task worktree; do not rely on an ancestor checkout's `node_modules`.

```sh
npm run test -- scripts/__tests__/docs-index.test.mjs
```

Run additional focused tests only when the ADR change also changes implementation
or executable contracts. A documentation record alone does not prove its decision
has been implemented.
