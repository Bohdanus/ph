# Multiple open documents: session lifecycle design

Status: proposal for owner review. No runtime code changes with this document.
Precondition named by [ADR 0001](adr/0001-multi-document-and-rendering-refactor-sequence.md): no tabs or
simultaneous documents before a written `DocumentSession` lifecycle. This is that lifecycle. Ownership
primitives already exist in `src/engine/workspace/session-identity.ts` (data and presentation tokens); the
provider that owns session ids, revisions and the activation epoch does not exist yet.

## What the editor is today

One document at a time. `StoreProvider` holds a single `documentId`, `history`, `historyIndex`, `layers`,
`selections`, `documentFrame`, `viewState`, colours and tool state in one reducer. Opening a file dispatches
`REPLACE_DOCUMENT` (from `hooks/useApp.ts`); when the new `documentId` differs, the reducer disposes the outgoing document's assets
through `getAssetRegistry().disposeDocument(...)`. There is no "other document" to switch back to.

## State split: per session versus workspace

Per session (must be isolated and swapped on activation):

- document identity and revisions: `documentId`, `documentRevision`, `branchRevision`
- content: `layers`, `deletedLayers`, `activeLayerId`, `history`, `historyIndex`, `durableDocument`,
  `durableStatus`, `durableDiagnostics`, `durableRenderProjection`, `durablePresentation`, `renderSelector`
- frame and file: `documentFrame`, `totalSize`, `fileName`, `hasImage`, `hasUnsavedChanges`
- selection: `selections`, `activeSelectionId`, `selectionDraft`, `selectionCleared`
- view: `viewState` (zoom, pan, rotation). Today `viewStateRef` is also a module-level singleton in
  `contexts/view-state.ts`, so a second session would share it.
- persistence: the autosave record.

Workspace-wide (shared, not swapped; this is a split to be created, because today these fields live in the same
reducer as the document and the split is a proposal, not current behaviour): `toolName` and tool settings, `color` and `backgroundColor`, the
selection clipboard (copy in A, paste in B is the expected behaviour), panel layout and theme, the asset
registry itself (keyed by document id already), and the memory budget.

## Module-level state that breaks isolation

These are singletons and need an owner decision each: scope to the active session, scope per session, or
keep global on purpose.

| State                                                               | Where                                                                        | Needed scoping                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| view transform                                                      | `contexts/view-state.ts` `viewStateRef`                                      | per session: pure helpers `viewTransformOf` and `viewStateForDocument` exist; the session record will hold the stash; nothing outside `view-state.ts` uses the helpers yet. Restoring must re-run display-scale compensation because the stored correction is relative to the viewport at stash time |
| colour samplers                                                     | `tools/color-sampler-store.ts`                                               | per session; it keys on the frame size alone (`WxH`), so two open documents of equal size would be mistaken for one                                                                                                                                                                                  |
| ruler measurement                                                   | `tools/ruler-measurement-store.ts`                                           | per session; it keys on document id plus frame, so it is correct today, but it has one slot that sessions would share                                                                                                                                                                                |
| open gesture                                                        | `hooks/document-gesture.ts`                                                  | gated, not scoped: the session activate step must call `refuseWhileDocumentGestureOpen()` and refuse the switch when it returns true (the call also cancels a pending operation that holds the claim) (PEWORK-620 audit)                                                                             |
| open filter dialogs and gallery drafts                              | `hooks/filter-gallery-draft.ts`                                              | already scoped: every draft and dialog records document id and revision and closes on mismatch; owners exist only for the mounted active session                                                                                                                                                     |
| remembered filter parameters                                        | `hooks/useFilterDialog.ts`                                                   | workspace-wide on purpose (decision to record)                                                                                                                                                                                                                                                       |
| filter backend note, command status, undo timings                   | `tools/filter.ts`, `hooks/command-status-store.ts`, `contexts/useHistory.ts` | telemetry or status; tag with the session id or leave global                                                                                                                                                                                                                                         |
| selection drag preview                                              | `hooks/selection-drag-preview.ts`                                            | gated, not scoped: every publisher now runs inside a document-gesture claim (a refused claim starts no drag since PEWORK-624), so the open-gesture refusal covers it                                                                                                                                 |
| pending precomputed filter result                                   | `filters/precomputed-filter-result.ts`                                       | keep global: content-addressed (algorithm, params, size and exact input bytes), so a cross-document hit equals what the processor would compute                                                                                                                                                      |
| last export marker                                                  | `contexts/useFile.tsx`                                                       | removed in PEWORK-620: nothing read it                                                                                                                                                                                                                                                               |
| autosave                                                            | `contexts/autosave-storage.ts`                                               | single fixed key `current`; needs one record per session id                                                                                                                                                                                                                                          |
| export memory policy                                                | `contexts/export-memory-gate.ts` `activePolicy`                              | workspace-wide, shared budget                                                                                                                                                                                                                                                                        |
| render telemetry                                                    | `contexts/render-telemetry.ts`                                               | workspace-wide, tag records with the session id                                                                                                                                                                                                                                                      |
| decoded selection-mask cache, text raster cache, FFT and LUT caches | `util/`, `tools/text.ts`                                                     | keep global; they are content-addressed and hold no document identity                                                                                                                                                                                                                                |
| asset registry                                                      | `contexts/asset-registry.ts`                                                 | keep one registry; it is keyed by document id, so the session id is the document id                                                                                                                                                                                                                  |

The content-keyed caches (`util/selection-mask.ts` decoded masks, the selection outline cache in `hooks/useSelectionAnts.ts`, text raster, FFT and LUT caches) hold no document identity and stay global. The list was built by grepping module-level mutable state and is not proven complete; slice 2 must repeat the search before scoping.

## Lifecycle

States: `opening` -> `active` or `background` -> `closing` -> `closed`. A session id is never reused.

1. **Open.** Allocate a new session id and register it before any async work starts. An import runs against
   a data token captured at open. If the user switches away while it runs, the import still completes into
   its own session. A closed session refuses the result.
2. **Activate.** Increment the activation epoch. Swap per-session state into the store. Canvas publication
   takes a presentation token, so a render begun in A before A -> B -> A is refused after the round trip.
   The store's token also carries the history cursor, so an Undo or a new edit in the same activation refuses it.
3. **Background.** The session keeps its history, layers and assets. Its leases stay held, so the memory
   budget must count them. A background session runs no render loop and accepts no tool input.
4. **Close.** Ask the dirty check for that session, not for the active one. Cancel pending operations,
   release asset leases, delete its autosave record, then mark the id closed so late callbacks are refused.
5. **Quit or reload.** Autosave restores each session that has a record, active one first.

## Hazards and the decision each needs

1. **Memory.** Every open raster counts. Opening must reserve through the existing export-style memory
   admission and refuse or ask before allocating. The workspace memory ledger in `src/engine/memory` (PEWORK-274) is the
   intended owner. Open question: how many documents or how many bytes, and what is refused first.
2. **Undo scope.** History belongs to the session. Undo, redo and the history panel act on the active
   session only. Cross-document operations (copy layer to another document) are a separate command that
   appends to the destination's history, never to the source's.
3. **Async completion.** Imports, saves, exports and filter previews must carry a token. The token kind
   decides the rule: data tokens survive activation changes, presentation tokens do not.
4. **Dirty tracking and unload.** `UnsavedChangesContext` must compute dirty over all sessions for the
   browser unload prompt, and per session for close.
5. **Autosave format.** Moving from one fixed key to one record per session id is a storage migration. It
   needs a version bump and a read path for the legacy `current` record.
6. **Replacement versus open.** Today "open file" replaces the document. Under sessions it opens a new one.
   Opening the same file twice must be a user choice, not an accident.

## Proposed implementation order

Each slice must land on its own with the existing single-document behaviour unchanged and a test that
fails without it.

1. **Session provider with one session.** Mint ids, own revisions and the activation epoch, and feed the
   existing identity tokens. No UI. Single-session behaviour is byte-identical.
2. **Scope the module singletons** from the table above behind session ids, still with one session.
3. **Autosave per session id** with migration of the legacy record.
4. **Memory admission for opens**, using the workspace memory ledger.
5. **Second session in the store**: store holds a session map; activation swaps. Behind a flag.
6. **UI**: tab strip (desktop and tablet/touch, no phone layout), close with dirty prompt, switch
   shortcuts. Document-visible changes keep one titled, replayable history entry each.
7. **Cross-document commands**: drag a layer between documents, copy and paste across sessions.

Slices 1 to 4 are refactors with no visible change, which is why they can ship before any UI.

## What this document does not decide

The document count limit, tab versus window presentation, whether closing the last session returns to an
empty workspace, and the keyboard shortcuts. Those need a product decision before slice 5.

## Open review findings on the session owner (17 Dec 2026)

A read-only review of the session owner code on local main found the following. Nothing in production builds the
workspace store or dispatches the park, switch or close actions yet, so every item is latent until the binding is wired.
The review was done by a model subagent, not the registered independent review; verify each item before acting.

- **Effect cleanups can dispose a live document.** Fixed under PEWORK-581, with a test. The provider cleanups keyed on the live document id decide from the
  parked set at cleanup time. The dispatcher edits that set synchronously, so a switch A to B followed by B to A before
  React flushes passive effects can run A's pending cleanup while A is live. Skip the cleanup when the dispatcher's
  current document id equals the released id, and add a test. Source verified; the React timing was not reproduced.
- **No activation epoch in the store.** The lifecycle claim that a render begun in A before A to B to A is refused after
  the round trip is not implemented: the store restores the same document id and revisions, and production code does not
  use presentation tokens. Correct the store-session header and either implement the epoch or weaken the claim.
- **Plain replacement while photos are parked.** A document replacement that does not retain the outgoing photo disposes
  the live photo but leaves the registry naming it active, so later publishes throw and closing the last photo is refused.
  The ordinary open route must go through the multi-photo add path, or be refused while anything is parked.
- **Unsaved parked photos.** The unload prompt reads only the live document's unsaved flag, and autosave has a single
  key, so a switch lets B overwrite A's autosave record.
- **Smaller items.** Revisions are not unique across documents because a replacement sets live revision plus one. The
  switch does not call the open-gesture refusal. View state and the colour sampler store are still single-document.
- **Test defect.** The park-switch test that a presentation promotion begun for A cannot reach B passes with or without
  its guard, because the layer has no canvas and a fresh canvas matches nothing. Give the layer a real canvas and assert
  that a promotion with A's canvas succeeds while A is live.

Two ownership rules the session owner now keeps:

- **The active session holds no document content (PEWORK-1414).** Its registry slot names the live document; the live store
  is the only owner of its layers, history and presentations. A full slice exists only while a photo is parked: it is
  captured from the live store as the photo departs and dropped from the registry as it returns.
- **Only accepted state is parked (PEWORK-1419).** Adding a photo, and any replacement that retains the outgoing document,
  is refused while a History navigation of the live photo is still pending, as switching and closing it already were.
  Closing an unrelated parked photo and a replacement that discards the outgoing document are not held up.

Memory rules for showing a parked photo (PEWORK-581). They matter only while a workspace memory ledger is active:

- **Closing the active photo asks first.** An ordinary close reserves what showing the neighbour takes before it switches. A
  denial leaves the photo active and unchanged; it never turns into a close without a neighbour, which only the user may ask
  for.
- **Switching asks first too (PEWORK-1449).** A switch reserves the same amount for its target, once, before anything is
  staged or dispatched. A denial changes nothing and also stops an earlier switch that is still preparing.
- **The estimate counts every display canvas.** No ledger entry covers the canvases on screen, so `activation-admission.ts`
  counts them in full, old and new, and deducts nothing that is about to be freed. The reservation is returned after the
  photo is painted. Text and shape layers are drawn again from source, so each counts once for the photo when visible and once
  for the layer list even when hidden.
- **Without a ledger the workspace shell stays shut.** `closeActiveWithoutNeighbor()` and `activateFromShell()` refuse with
  `no-ledger`, because nobody could admit the way back. Ordinary closing and switching do not need one.
- **A failed release keeps the photo open.** Leaving the screen and releasing are two registry steps, so a photo whose release
  failed stays listed, cannot be activated, and can be closed again. Closing another photo passes over it.
- **Coming back overtakes imports.** One begun in the shell must not publish over the photo that returned.
