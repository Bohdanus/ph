# PEWORK-1628 current-main allocation and custody census

**Source pin:** designated local `main` is clean, frozen, and idle at `5ac60c7c1d23ba02641ca15385afedb694bff3d3`; `origin/main` and `mirror/main` both remain at `08d0cd95f911e82d35b8781bd71ea2ed1ca733cb`. The only local-main delta from the paired published tip is PEWORK-1432's E2E update to `e2e/two-photo-real-journeys.spec.ts`; all listed runtime source blobs below are identical at both pins. This report branch is currently based on `08d0cd9` and must be refreshed onto the exact local-main tip before landing. This is the first-delivery slice requested by PEWORK-1628: Open/PSD import, workspace switch/presentation, History, and parked Close. Other producer families remain deferred until after the PEDEC-50 pilot. No runtime files were changed; this audit ran no tests, memory benchmark, or peak benchmark.

## Decision vocabulary

- **Exclusive gate:** allows one conflicting operation at a time. It serializes overlap but does not itself enforce a numeric byte ceiling.
- **Numerical admission:** reserves a modeled byte amount in `WorkspaceMemoryLedger` before the relevant staged work. This model is not a browser/native/GPU high-water measurement.
- **Custody/settlement:** records which document owns a backing and returns accounting only after physical retirement is confirmed.
- **Qualification:** measured behavior for a specified browser, device, file size, and peak interval. The source contracts below do not establish this.

## Owner direction

PEDEC-51 (PEMSG-13185) clarifies the PEDEC-50 execution priority: prioritize serialization of actual human editing paths through one shared authority and a reactive busy UI. Do not treat synthetic fault injection or a syntactic allocation-site count as individual production defects. This census records traced producer/reader/retirement boundaries and existing owner lanes, not a second runtime implementation.

## Shared contract across the four rows

The existing page-scoped `OpenPhysicalScope` is the arbitration point; `WorkspaceMemoryLedger` is the separate numerical accounting authority. A ledger reservation alone is not a common editor-operation owner. The PEWORK-1672 integration should require one live top-level owner before an independent command flushes a draft or starts pixel-sized work. Where dimensions are known, reserve modeled peak before allocation; where a decoder hides dimensions until it returns, hold exclusivity before read/decode and reserve any subsequent app-owned backing before creating it. A modeled estimate remains distinct from measured browser/GPU peak.

The PEWORK-1672 integration should require nested work to carry the exact live parent owner and a child receipt through allocation and until it can no longer publish. Children should not acquire as unrelated siblings or borrow an ambient grant. If a parent is revoked while a child is finishing, exclusion should remain through that exact owner/child hold or through the child's exact registered retirement debt until settlement. Failed cleanup should preserve the exact resource receipt and its debt for retry; attempted close/reset should not count as settlement until the defined observable effect is confirmed.

The owner-routed deterministic qualification is a real mounted editor path with controlled native completion: hold producer A, attempt independent B, and verify B is refused before its factory, dirty flush, or Store mutation; verify A's accepted pixels/history remain unchanged; settle A through the real custody path; then verify a fresh B succeeds. Add exact same-owner child success, parent-revoked child settlement, idempotent/foreign release, cleanup failure and retry cases. Existing sealed-scope and backing-custody tests provide low-level controls; they do not replace mounted user-path proof. These are proposed owner qualification cases, not tests run or a new phase gate. Keep them separate from 12/25 MP hardware qualification, which this source audit did not perform.

**Human-visible state:** the Open physical scope exposes idle/refusal notification and ownership queries, but the inspected API does not provide a general reactive start/end projection for every heavy/topology hold. Open and workspace flows have local feedback; that is not one page-wide busy projection. PEDEC-51's UX direction therefore remains an owner integration item alongside common admission. This census adds neither another lock nor another UI dispatcher.

## First-delivery rows

Each source pin is the Git blob ID at the exact source commit above, not a line-number citation.

### Open / PSD source pins

- `open-decode-lane.ts`: `75ff1a657537f4e93fbd98a1dc36f250ca010e83`
- `image-load-save-utils.ts`: `8d50bb2cf982a72a097463d9fb67d7964924fe08`
- `useApp.ts`: `ceaaad8b66ceb2293c3bee744a5c956894238ef1`
- `psd-utils.ts`: `e60e1900cc88098b532e11e292f9343553b64e58`
- `tiff-utils.ts`: `93e0d8330577c758af1a2ab18ef61e8d931c9603`
- `bmp-utils.ts`: `1d28ca93d478c4e638209ae882e75fdebfeb5373`
- `avif-utils.ts`: `7a3eebdc18bf6ed9db944014c566039fd3969817`
- `ico-utils.ts`: `7f3783e6983ea6f7be2b1423c9121509de4b5694`

Existing owner lane: PEWORK-1672 common authority; PEWORK-1664 custody/ledger; PEWORK-1642 and PEWORK-1907/1918 Open receipts and intent.

### Switch / presentation source pins

- `store-workspace.ts`: `9b2473973a6247f691da8697bc773811275b0c8e`
- `activation-admission.ts`: `ed40f25d777b4fd7376c011ad78b537e18bdb57a`
- `StoreContext.tsx`: `ef9a025e09839cbf2d633f0d87bf41e290ac247b`
- `layer-presentation.ts`: `1268b0f498657483f86c9fbd75a60c43d27b3548`
- `useLayer.ts`: `2f0d9c3b55ad77822bfd7282720f37c1babe0dfc`

Existing owner lane: PEWORK-1672 common authority; PEWORK-1666/1703 and PEWORK-1750 presentation/direct-publish review.

### History source pins

- `useHistory.ts`: `906cf8fb5c46b3a89a716360388c783efc6c5211`
- `durable-compositor.ts`: `31b92616bafcaa9c0ac4eeb5b323fe9d7e37c4a5`

Existing owner lane: PEWORK-1672 common authority; PEWORK-1664 custody/ledger; existing history/replay owner scopes.

### Parked Close source pins

- `store-workspace.ts`: `9b2473973a6247f691da8697bc773811275b0c8e`
- `StoreContext.tsx`: `ef9a025e09839cbf2d633f0d87bf41e290ac247b`
- `physical-backing-custody.ts`: `950a6e425b07e715423f4d6a1496c3d32f9e9a4a`
- `e2e/two-photo-real-journeys.spec.ts` (local-main-only PEWORK-1432 user journey): `f3ce323772251d70c05c76e1fe0ca494f2ab9d49`

Existing owner lane: PEWORK-1664 custody/ledger; PEWORK-1954/1964 exact holder and settlement receipts.

### Cross-cutting busy projection source pin

- `open-physical-scope.ts`: `97d00408becaf00eaf4ca85315fe54d2f8af75bd`

Existing owner lane: PEWORK-1672 / PEDEC-51 integration.

### Open / PSD import findings

- **Source entry and authority:** `open-decode-lane.ts` `reserve`, `run`, and `enter` retain page-scoped Open custody through decode/publication and refuse a competing lane, active decode, or document gesture. `setImageFromUpload` in `useApp.ts` holds the page's heavy import operation through `importUpload`. This is serialized ownership, not a numeric byte ceiling.
- **Borrowed/fresh and modeled admission:** PSD image layers are converted sequentially; `immutableRaster` may create fresh bitmaps. The import-level heavy hold and backing-identity tracking exist, but no per-copy numerical reservation is visible before each native `createImageBitmap`. Unknown decoder scratch and browser/GPU peak are unmeasured.
- **Accepted/refused consumer and retirement:** successful rasters are adopted after `REPLACE_DOCUMENT`; StoreContext receipt/owner checks fence publication. Failure/refusal closes created copies. A narrower cancellation seam remains: `loadDocumentFile` checks `isWanted` before TIFF/BMP/AVIF/ICO helpers but does not pass it into them. If the request becomes unwanted during TIFF/BMP/AVIF `arrayBuffer()` or ICO sliced-Blob reads, a helper can continue into codec/raster/decode work before outer `takeIfWanted`. On late decoded images `takeIfWanted` detaches `src`; that and retained Open custody do not prove native memory reclamation. This is a source-visible cancellation-contract gap, not evidence of concurrent over-admission or a leak. Route a delayed-read test and helper-interface choice through PEWORK-1672/1642 and existing Open owners; do not add a parallel writer.

### Switch / presentation findings

- **Source entry and authority:** `switchTo` obtains an editor owner when the mounted host supplies a valid authority, then `admitNeighborActivation` can reserve modeled target display memory in `WorkspaceMemoryLedger` before switching. Its reservation is held through paint/staged-surface settlement. Without a ledger, an authority-backed switch delegates to the registry under the owner. With no host authority, a ledger can still perform numeric admission when transition/target preconditions pass, but that branch does not acquire the mounted editor owner; absent ledger or failed preconditions delegate to the registry. The estimate models display surfaces, not physical peak.
- **Presentation source/output and consumer:** `useLayer` requests optional presentation promotion after the producer action dispatches, including a same-tick deferred commit path. StoreContext immediately starts a batch of `materializePresentationBitmap` calls, which can create fresh `ImageBitmap`s; the presentation scope later tracks delivery/ownership and stale-result handling. That later check does not itself prevent native copies from starting and does not establish a common owner or numerical reservation before each copy. If optional promotion cannot acquire common authority, preserve the already accepted edit and existing usable source surface; do not roll back logical editing.
- **Retirement and route:** keep source-reader custody and each started child/output through adoption or retirement; stale/foreign results must retain existing cleanup. This seam belongs to PEWORK-1666/1703 and direct presentation review PEWORK-1750 under the PEWORK-1672 integration; it is not evidence of a user-visible over-budget event or observed native peak.

### History findings

- **Source entry and authority:** `resetHistoryTo` checks foreground admission before committing a draft or starting replay. Replay can create layers and processor input/sample/output scratch; its `finally` path releases step-owned scratch. Durable publication has its own page hold, parent/child ownership, and composition backing reservations. A foreground refusal check is not a numeric replay reservation.
- **Consumer and settlement:** current source preserves accepted durable status when frame comparison is refused before replay dispatch; that affects failure classification/state preservation, not allocation admission. Accepted durable publication and replay cleanup remain separate from refused pre-dispatch work. This audit did not demonstrate total decoder/GPU peak or a physical memory high-water bound.
- **Route:** keep the existing durable compositor/ledger boundary and route any additional common-owner or settlement change through PEWORK-1672/1664 and existing history owner scopes. No competing runtime edit is proposed.

### Parked Close findings

- **Source entry and authority:** `closeParked` checks authority, runs a rollback-capable registry transaction, and delegates an exact `RELEASE_PARKED_DOCUMENT` receipt. StoreContext refuses non-parked or concurrently releasing documents, holds document releases during disposal, and releases presentation custody.
- **Borrowed/fresh and modeled admission:** `FreshBacking` reserves numeric bytes only when a ledger and known dimensions are supplied. Shared presentation owners can keep a charge until the final owner closes. This does not imply every allocation was numerically reserved at creation.
- **Accepted/refused consumer and settlement:** success is receipt-gated; failure leaves the document parked and marks release failed for retry. After earlier partial disposal, a successful retry may remove the parked record while keeping accounting conservatively charged until teardown. Physical backing retirement closes/resets the exact backing before releasing its lease and reporting settlement. These are modeled custody outcomes; a close/reset callback does not prove browser/GPU reclamation. Route missing terminal receipts through PEWORK-1954/1964 and the shared PEWORK-1664 owner; do not make a parallel release path.
- **Current user-journey test boundary:** the local-main-only PEWORK-1432 spec exercises dirty parked-photo close, exact survivor pixels/History cursor, and a later third-photo open. It observes aggregate ledger growth/refusal; the spec itself says these counters cannot assign charge to one photo, prove retirement, or prove workspace teardown. This is useful mounted UI/state evidence, not exact per-photo custody or physical settlement proof. The spec was source-read, not run in this audit.

## Findings and disposition

1. **Common admission point:** use page-scoped `OpenPhysicalScope` as the exclusive arbitration point and the existing `WorkspaceMemoryLedger` for modeled bytes; these are distinct responsibilities. Require a live top-level owner before an independent human command flushes or starts pixel-sized work.
2. **Delegation rule:** nested producers should carry the exact live parent capability and child receipt through publication or retirement. Children should not acquire as unrelated siblings. If a parent is revoked, exclusion should remain through the exact child hold or registered retirement debt until settlement.
3. **Failure/settlement qualification:** hold A, prove independent B refuses before factory/flush/Store mutation, preserve accepted pixels/history, settle A through actual custody, then admit fresh B. Add same-owner child, parent-revoked child, idempotent/foreign release, and cleanup-failure/retry cases. These are proposed owner tests, not run results or a new gate.
4. **Remaining scope:** this first delivery does not classify Merge/flatten, Paste, resize/crop, filter, autosave/export, thumbnail/cache, or GPU/worker producers. Keep those families for the post-pilot census, joining PE1984 by command family and source entry. Do not report the whole producer-family census or PEDEC-50 qualification as complete.
5. **Qualification boundary:** no 12/25 MP physical peak, browser-native/GPU high-water, or OOM conclusion was established. Close/reset and lease release prove only the modeled settlement sequence unless the owner has a separate observable terminal receipt.

## Code paths checked

The named runtime paths and functions below were checked at both `08d0cd95f911e82d35b8781bd71ea2ed1ca733cb` and `5ac60c7c1d23ba02641ca15385afedb694bff3d3`; the only intervening file change is the separately pinned PEWORK-1432 E2E spec. Exact source blob IDs are in the first-delivery source-pin groups. They are not benchmark receipts.

- Open/PSD and custom-loader cancellation: `src/contexts/open-decode-lane.ts`; `src/contexts/image-load-save-utils.ts`; `src/hooks/useApp.ts`; TIFF/BMP/AVIF/ICO helpers.
- Workspace switch/presentation: `src/contexts/store-workspace.ts`; `src/contexts/activation-admission.ts`; `src/contexts/StoreContext.tsx`; `src/contexts/layer-presentation.ts`; `src/contexts/useLayer.ts` producer entry.
- History replay/composition: `src/contexts/useHistory.ts`; `src/contexts/durable-compositor.ts`.
- Parked Close and exact backing settlement: `src/contexts/store-workspace.ts`; `src/contexts/StoreContext.tsx`; `src/contexts/physical-backing-custody.ts`.
- Human-visible busy state: `src/contexts/open-physical-scope.ts` notification and ownership-query surface.

Later producer families listed in the card are intentionally deferred until after the pilot; no findings about those families are part of this first-delivery disposition.
