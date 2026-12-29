# PEWORK-1874 keyboard and Close probe

This Chromium diagnostic mounts the real Store, workspace, FileProvider,
keyboard provider and Save shortcut with two photos. It checks the carousel's
explicit Discard path separately from a hypothetical deferred Close. Only the
test connects the real confirmation component to the Close decision callback.

In this worktree, start Vite with
`npm run dev -- --host 127.0.0.1 --port 42187`, then run
`node e2e/fixtures/keyboard-close/prove.mjs`. Set `CHROMIUM_PATH` to an
installed headless Chromium executable if Playwright's browser is unavailable.

The diagnostic expects the lower-level shortcut to reach Save in the
non-modal control. Revisit that expectation if the admission policy changes.
The fixture has a committed dirty photo and no staged draft, since Close
refuses staged work at entry. The canvas meter counts allocations through
`document.createElement('canvas')` and the encoder meter records browser PNG
encoding through `toBlob`.
