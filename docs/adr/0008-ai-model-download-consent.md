# ADR 0008: Consent before an AI model download

- Status: **Proposed.** A proof of concept with documented seams; not wired into the app.
- Date: 2026-12-17
- Card: PEWORK-1025 (PE1025). Consumers to come: PEWORK-1026 (Face Selection), PEWORK-158 (Background Selection)
- Baseline: `main` at `d30cf08f1`
- Code: `src/engine/ai-models/` (`types.ts`, `validate.ts`, `plan.ts`, `ledger.ts`, `format-size.ts`,
  `vault-adapter.ts`, `session.ts`, `candidates.ts`) and `src/components/ModelConsentDialog/`. Tests in
  `src/engine/ai-models/__tests__/` (synthetic fixtures in `fixtures.ts`, a shared fake device in `fake-world.ts`) and
  `src/components/ModelConsentDialog/__tests__/`
- Builds on: the model vault (PEWORK-215, [`briefs/model-vault.md`](../briefs/model-vault.md)), reused unchanged

## Decision

No model file is fetched until the app has shown what the model is for, every file it needs with its size, the total,
who provides it and that the photo stays on this device, and the user has pressed Download. The one exception is the
owner's small-download rule (17 Dec 2026): a first-use download whose **aggregate** missing bytes are **strictly
fewer than 500,000**, for a set whose whole install is also under 500,000, starts on intentional feature use without
a dialog. Consent is given for a **set** of files, never for a part of it, and it is bound to that set's digests and
total.

**One feature is exactly one set.** A feature lists everything it needs (weights and every runtime file it does not
ship) in one `ModelSet` and plans, asks and downloads through one session for that set. A feature must not be split
into several sets, and two features must not share a set, or the aggregate rule could be dodged.

## Contract

### The packaged manifest (`ModelSet`, schema 1)

| Field                                | Rule                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `family`, `version`                  | plain names (the vault's rule)                                                                                                                                                                                                                                                                      |
| `status`                             | `test-fixture` (tests only), `candidate-not-admitted` (inert data), `admitted`                                                                                                                                                                                                                      |
| `displayName`, `purpose`, `provider` | trimmed, non-empty, at most 80 / 120 / 80 characters; no control characters (so the purpose is one line) and no bidirectional overrides                                                                                                                                                             |
| `backend`                            | `wasm-cpu`, `webgl2` or `webgpu`                                                                                                                                                                                                                                                                    |
| `assets[]` (1 to 16)                 | `id`, `role` (`weights` or `runtime`), `file`, pinned `version`, `url`, `fetchable`, exact `bytes` or null, `sha256` or null, `license` (the vault's `LicenseInfo`: model or runtime license)                                                                                                       |
| `url`                                | canonical https (the parsed `href` equals the text); no credentials, port, query or fragment; every path segment a plain name (no `%`, empty or dot segments); no moving segment (`latest`, `main`, `master`, `head`, `nightly`, `current`, any case); the asset's `version` must be a path segment |
| derived `setId`                      | SHA-256 of the sorted asset digests joined by LF; null when any digest is unknown                                                                                                                                                                                                                   |
| derived `sourceHosts`, `totalBytes`  | distinct hosts; sum of bytes or null                                                                                                                                                                                                                                                                |
| derived `disabled[]`                 | why the set cannot be downloaded (below); empty when it can                                                                                                                                                                                                                                         |

`validateModelSet(value, options)` never throws: it snapshots own data properties once (a getter is never invoked and
is `malformed`; a Proxy whose traps throw is `malformed`; an object with more keys than its schema is refused as
`unknown-key` before any value is read, with a detail of at most five names), refuses with typed codes (`malformed`, `unsupported-schema`,
`unknown-key`, `bad-text`, `bad-asset`, `bad-url`, `mutable-url`, `bad-license`, `duplicate-asset` for a repeated id or
digest, `no-weights`, `too-many-assets`) and returns frozen output. A structurally valid set can still be
undownloadable; that is `disabled`, not a refusal, so the dialog can say why:

| Disabled code                | When                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `not-admitted`               | `candidate-not-admitted`, or an `admitted` set whose asset fails the vault `admission()` |
| `test-fixture-outside-tests` | a `test-fixture` set validated without `allowTestFixtures`                               |
| `unknown-size`               | `bytes` is null                                                                          |
| `unknown-digest`             | `sha256` is null                                                                         |
| `unknown-provenance`         | license `weightsOrigin` is empty or `spdx` is `unknown`                                  |
| `host-not-allowlisted`       | the URL host is not in `options.allowedHosts` (**empty in production**)                  |
| `not-fetchable`              | `fetchable: false` (a source-of-record string)                                           |

### The first-use plan

`planFirstUse(set, cached)` is pure. `cached` maps asset id to a vault state (`absent`, `evicted`, `partial`,
`corrupt`, `ready`) or `bundled` (shipped with the app, or a shared runtime file installed by another set under its
own vault family). `ready` and `bundled` files are not fetched; every other state is missing.

1. A set-level `not-admitted` or `test-fixture-outside-tests` is `blocked`, **even when everything is cached**.
2. Nothing missing: `ready`.
3. Any disabled reason on a missing file, an unknown missing size, or an unknown set id: `blocked`. A reason on a
   file that is already stored does not block.
4. `silent-download` only when BOTH the missing total and the set's **install total** (every file that is not
   `bundled`, stored ones included) are `< 500,000`. Otherwise `needs-consent`, disclosing the missing total. The
   comparison is on **sums** (weights and runtime), so two 300,000-byte files are one 600,000-byte question, and a
   consent-sized set never becomes silent for its remainder after a Cancel, a failure or a partial eviction. Stored
   files of the set shrink the figure the dialog discloses; they never remove the dialog.

| Case (owner, 17 Dec)                   | Plan                         |
| -------------------------------------- | ---------------------------- |
| 499,999 bytes                          | `silent-download`            |
| 500,000 bytes                          | `needs-consent`              |
| 500,001 bytes                          | `needs-consent`              |
| unknown size (even 10 bytes)           | `blocked`, never silent      |
| two uncached 300,000-byte files        | ONE `needs-consent`, 600,000 |
| 300,000 + 300,000, one of them stored  | `needs-consent`, 300,000     |
| 300,000 + 300,000, one of them bundled | `silent-download`, 300,000   |

### Consent

A consent key is `{ setId, digests (sorted, of the missing files), totalBytes }`. A consent given for key G covers a
later key W only when `W.setId = G.setId`, every digest of W is in G and `W.totalBytes <= G.totalBytes`: a smaller
remainder (a retry after some files were stored) proceeds; anything new or larger is a new question. So a new model
version (new digests, new set id), a changed size or file list, and a re-download after eviction (the record was
consumed, below) all show the dialog again.

The `ConsentLedger` is **memory-only in production**: one record per (session, set), living as long as the tab. A
reload is therefore a new session that asks again, by construction. The storage port exists for tests only (shared
storage there proves that another session's record never counts, so racing tabs do not consent for one another).
Records are consumed when the set becomes ready, revoked on Cancel, on Dismiss of a failure and when a silent download
starts, and kept on failure only until the user either presses Retry or dismisses it. Anything storage returns that
does not parse to the schema, or a read that throws, is no consent.

### The session

`ModelConsentSession` (one per set per tab) has the phases `idle -> prompting -> downloading -> ready | failed |
cancelled`, moved by explicit events only: `request` (intentional feature use), `confirm` (Download), `cancel`,
`escape` (= Cancel, also during a download), `retry` (only from `failed`), `dismiss`, and `hover` / `idle`, which do
nothing. The download runs through `pump(maxSteps)`, which advances the vault's `ensureModel` for one asset at a time.

- **The network is reachable from one method only** (`startDownload`), which admits a `silent-download` plan or a
  `needs-consent` plan this tab's ledger covers. A Download whose consent could not be recorded starts nothing.
- On `confirm` the disk is read again: a question that grew while the dialog was up is asked again; one that shrank
  (another tab stored a file) proceeds; one that is now `ready` needs nothing.
- A fresh `request` never reuses a consent: only an explicit `retry` from `failed` does.
- Every event and every `pump` is handled without throwing. A storage or ledger port that throws while the dialog is
  up leaves it up with `failure: 'storage'` (no download starts); elsewhere the session becomes `failed: 'storage'`.
  `network.open` runs outside the vault's own catch, so a throw there is caught by the session as `network`.
- When the last queued file is stored the session plans again before saying `ready`: a file that was stored at plan
  time but evicted during the download gives `failed: 'evicted'`, the consent is kept, and Retry fetches it.
- `request` reads storage only. A file the vault calls `ready` (manifest and length) is hashed once per session with
  `verifyFile` before it counts; a file that fails is removed and planned as missing (otherwise `ensureModel` would
  treat it as ready and never fetch it again). A verified set is ready offline: no dialog, no network.
- A cancel before the stream opened stops at once (no request is made, the lock request is withdrawn); after it
  opened, the vault sees the cancel within one chunk, removes the partial file and releases the lock; the stream is
  aborted. Files completed before the cancel stay: they are whole and verified.
- Failures map to user states, nothing of the failed file is kept, and the session never retries by itself:

| Vault result                                     | `FailureKind`                              |
| ------------------------------------------------ | ------------------------------------------ |
| `offline` (stream threw)                         | `network`                                  |
| `no-space` (quota check or `QuotaExceededError`) | `quota`                                    |
| `corrupt`, stream ran past the length            | `oversize` (at most one extra byte stored) |
| `corrupt`, stream ended short                    | `truncated`                                |
| `corrupt`, otherwise                             | `digest-mismatch`                          |
| `failed` (another write error), or a port threw  | `storage`                                  |
| `network.open` threw                             | `network`                                  |
| all stored, but a stored file vanished meanwhile | `evicted`                                  |

### Transport (`vault-adapter.ts`)

The `ModelNetwork` port has one method, `open(request)`, and the request is fixed: `GET`, `credentials: 'omit'`,
`referrerPolicy: 'no-referrer'`, `redirect: 'error'`, `cache: 'no-store'`, `mode: 'cors'`, the pinned URL, and the
expected length and digest. It has no body and no headers, so no image data can travel. Chunks are re-cut to the vault
chunk (1 MiB); a stream that runs past the pinned length is cut one byte past it and aborted. Hashing, the length
check, cleanup and the manifest-last commit are the vault's `ensureModel`, unchanged.

Cross-tab: every asset is a vault model `family/version.assetId`, so each has the vault's own lock name
(`model-download:<family>/<version>.<assetId>`). The second tab waits for the lock, reads the disk again and finds the
file ready: one fetch per file between tabs (tested over 2 x 200 seeded schedules of two tabs that both pressed
Download, either tab asking first, even and uneven chunk sizes, most schedules with both tabs downloading at once). A
file another tab finished is trusted through the vault's manifest-last write: the manifest exists only after that tab
checked the length and the SHA-256; this tab hashes it only at its next `request` (once per session).

### The dialog (`ModelConsentDialog`)

Title "Download <name>?", the purpose line, each missing file (Model / Runtime file) with its size and its exact
bytes as visible text, "Total download: <size> (<exact> bytes)", "Provided by <provider>, downloaded from <hosts>"
(only the hosts of the files still missing), "Photo stays on this device.", and Cancel then Download. Cancel takes the initial focus; Tab is trapped; Escape and the backdrop are Cancel; focus returns to the
opener (`useDialogFocusContainment`, shared with the other dialogs). Download is disabled, with the reasons listed and
tied to the button by `aria-describedby`, for anything but a `needs-consent` plan with a known total. It renders text only: no image, script or link element,
and no request on mount, hover, Escape or close (tested with spies on `fetch` and `XMLHttpRequest`).

Sizes come from one helper, `formatDownloadSize`: decimal units (B, whole kB, MB and GB with two decimals), **rounded
up** at the last shown digit, so the disclosure never shows less than the bytes: 3,758,596 is "3.76 MB" (the owner's
figure), 4,574,861 is "4.58 MB", 500,001 is "501 kB" rather than "500 kB". The exact count is always beside it.

## Candidates (inert)

`candidates.ts` records the owner's two candidates as data with `status: 'candidate-not-admitted'`, `fetchable: false`
URLs and unreviewed licenses: MediaPipe Face Landmarker float16 version 1 (3,758,596 bytes, pinned `/float16/1/`,
never `latest`) and U2-Netp ONNX (4,574,861 bytes). Their runtime files are **not chosen** and are listed with unknown
size and digest on a reserved `.invalid` host, so the weights' size is never presented as the first-use total. Both
plan as `blocked: not-admitted`, cached or not, under any validator options; the vault's `admission()` also says
needs-review. The U2-Netp source URL is the commonly used rembg release asset and was not checked here.

## Verification

- 121 tests in 6 files; the owner's fixed cases are hand-written oracles; the size formatter has a hand-written table
  and a 2,000-value property (never below, never more than one last-digit step above).
- Mutation check (exact-once source replacement, `vitest --bail 1`, file restored in `finally`): 36 of 38 single
  mutants killed. Among them: `>=` to `>` at the threshold, the threshold moved by one byte, per-asset instead of
  aggregate, the install rule removed or counting stored files as zero, cached files counted, each consent-key field
  ignored, another session's record counted, a shared ledger slot, consent not consumed on ready, no re-plan at the
  end of a download, Dismiss or a silent start keeping a consent, a prefetch on hover, the start guard removed, Cancel
  before open still opening, `network.open` failures labelled `storage`, `dispatch` or `pump` letting an exception
  out, verification skipped, the oversize cut and the 1 MiB re-cut removed, `credentials: 'include'`, the canonical
  `href` and plain-segment URL checks removed, the ledger's digest shape check loosened, allowlist bypass and
  round-to-nearest sizes.
- Survivors: a `confirm` that ignores growth is stopped by the start guard (killed when combined with the guard's
  removal: the intended two layers); removing the early stop when collecting unknown keys is equivalent in result
  (the refusal detail is cut to five names either way, and 100,000 keys still validate well under the 1 s bound).

## Not done: integration handoff

Nothing imports this module yet. To ship it:

1. **A real `ModelStoragePort`** over OPFS (one directory per vault model, the manifest written last) and Web Locks
   (`navigator.locks.request` with an `AbortSignal` so `releaseLock` can withdraw a pending request). The vault's open
   items apply (Firefox, Safari, `persist()`, atomicity of the two deletes).
2. **A real `ModelNetwork`** over `fetch` with exactly the request fields above, `response.body.getReader()` for
   `next()` (made synchronous per chunk by a worker-side queue, or by turning the session's pump into an async loop),
   and `AbortController` for `abort()`. It must refuse a redirect and must not add headers.
3. **A scheduler** that calls `session.pump()` (for example once per animation frame or from a worker message loop)
   and re-renders progress from `session.view()`.
4. **The feature entry points** (Face Selection, Background Selection) call `dispatch({ type: 'request' })` on
   intentional use only (never on panel open or hover) and render `ModelConsentDialog` while the phase is
   `prompting`; the failure texts are `FAILURE_MESSAGES`.
5. **A production allowlist** and an `admitted` set with reviewed licenses, measured runtime files and their bytes
   and digests. Until then nothing is downloadable, by construction.
6. **Ledger**: the default in-memory `ConsentStorage`, one ledger per tab with a random session id
   (`crypto.randomUUID()`). Do not back it with `localStorage` or `sessionStorage`: consent must not outlive the tab.
7. **Verification off the main thread**: `cacheStates` runs `runToEnd(verifyFile(...))` synchronously, which is
   fine for the synthetic fixtures and wrong for a 4 MB model on a phone; move it into the worker that owns OPFS.
   The `removeModel` after a failed verification must take the download lock (`model-download:...`) first, as the
   vault's own cleanup does; this module calls it without the lock.
8. **A write that throws after the stream** (for example `writeManifest`) leaves a file without a manifest; the vault
   classifies it `partial` and the next lock holder deletes it. The real storage port must keep that property.
9. **FLT-AI-WIRE-PROOF** (cannot run here: no real browser with the wired build, no GPU, no real assets). It needs: a
   production build (`vite build`, served by `vite preview`) with the real storage and network ports and one admitted
   set served from an allowlisted test host; a Playwright run that records every request through `page.on('request')`
   and a HAR, from a cold profile, through these steps: load, open the feature panel, hover the entry point, wait idle
   10 s, press the entry point, see the dialog, press Escape, press it again, Cancel, press it again, Download. Pass
   when there is no request to the model host (or any non-app host, any `HEAD`, any `prefetch`/`preload` link, any
   telemetry endpoint) before the Download click; after it, exactly one `GET` per missing file, without `Cookie`,
   `Authorization` or `Referer` headers and without a request body; a second tab started during the download makes
   no request to the model host; a reload with the network offline reaches `ready` without a dialog; after clearing
   the model directory the dialog is shown again. The same run with a set under 500,000 bytes shows no dialog and
   fetches on the press only.
10. **Recovery storage untouched**: this card changes no IndexedDB, autosave or recovery code (the diff is limited to
    the new directories, this ADR and one index row). Under quota pressure the vault refuses a download with
    `no-space` before writing (size plus 64 MiB headroom) rather than evicting anything; `planEviction` is not called
    here. Whether a model download may ever evict recovery data is for the wiring card to decide, and the
    recommendation below is no.

### Review notes carried to the wiring slice

- A write that fails with a non-quota error, followed by a `removeModel` that also fails, can leave a partial file with no manifest. Locks are released and the stream is aborted; the next plan counts the file as missing and `ensureModel` removes it before the next write, so it repairs itself.
- The plain-segment URL rule refuses `@`, `~`, `+` and `%20` in paths, so npm-CDN style runtime URLs such as `/npm/@pkg@x/...` can never validate. Runtime files must be self-hosted under plain-name paths, or the rule widened later with tests.
- `bundled` is trusted without a check (a mis-wired caller could mark an absent shared runtime as present and get a "ready" set that fails to load; it can never cause a download). Wiring should let `bundled` mean only files shipped with the build and take "shared runtime already stored" from a verified vault read of the runtime's own family.

## Decisions recorded (formerly open questions)

1. **Consent does not survive a reload.** The ledger is memory-only; a reload is a new session and asks again.
   Nothing resumes silently.
2. **Only an explicit Retry reuses a consent.** A fresh `request` after a failure shows the dialog again (for a
   consent-sized set; see the install rule), and Dismiss forgets the consent.
3. **Files completed before a Cancel are kept**: they are whole and verified. Because of the install rule, the rest of
   a consent-sized set still asks (for the smaller remainder).
4. **The dialog shows provider and hosts**, but only the hosts of the files still to be fetched.
5. **Shared runtime files get their own vault family.** A runtime file stored by another set is passed as `bundled`
   (shared) and does not count; a missing runtime file always counts toward this set's missing and install totals.
6. **Never evict recovery data.** Other models only through `planEviction`, disclosed to the user, in a later card. A
   download refuses with `no-space` rather than evicting anything silently.
