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
- persistence: the autosave record and the last export marker.

Workspace-wide (shared, not swapped; this is a split to be created, because today these fields live in the same
reducer as the document and the split is a proposal, not current behaviour): `toolName` and tool settings, `color` and `backgroundColor`, the
selection clipboard (copy in A, paste in B is the expected behaviour), panel layout and theme, the asset
registry itself (keyed by document id already), and the memory budget.

## Module-level state that breaks isolation

These are singletons and need an owner decision each: scope to the active session, scope per session, or
keep global on purpose.

| State                                                               | Where                                                                        | Needed scoping                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| view transform                                                      | `contexts/view-state.ts` `viewStateRef`                                      | per session: pure helpers `viewTransformOf` and `viewStateForDocument` exist; the session record will hold the stash; nothing outside `view-state.ts` uses the helpers yet. Restoring must re-run display-scale compensation because the stored correction is relative to the viewport at stash time                                                                                                            |
| colour samplers                                                     | `tools/color-sampler-store.ts`                                               | per session; it keys on the frame size alone (`WxH`), so two open documents of equal size would be mistaken for one                                                                                                                                                                                                                                                                                             |
| ruler measurement                                                   | `tools/ruler-measurement-store.ts`                                           | per session; it keys on document id plus frame, so it is correct today, but it has one slot that sessions would share                                                                                                                                                                                                                                                                                           |
| open gesture                                                        | `hooks/document-gesture.ts`                                                  | gated, not scoped: the session activate step must call `refuseWhileDocumentGestureOpen()` and refuse the switch when it returns true (the call also cancels a pending operation that holds the claim) (PEWORK-620 audit)                                                                                                                                                                                        |
| open filter dialogs and gallery drafts                              | `hooks/filter-gallery-draft.ts`                                              | already scoped: every draft and dialog records document id and revision and closes on mismatch; owners exist only for the mounted active session                                                                                                                                                                                                                                                                |
| remembered filter parameters                                        | `hooks/useFilterDialog.ts`                                                   | workspace-wide on purpose (decision to record)                                                                                                                                                                                                                                                                                                                                                                  |
| filter backend note, command status, undo timings                   | `tools/filter.ts`, `hooks/command-status-store.ts`, `contexts/useHistory.ts` | telemetry or status; tag with the session id or leave global                                                                                                                                                                                                                                                                                                                                                    |
| selection drag preview                                              | `hooks/selection-drag-preview.ts`                                            | gated, not scoped: publishers normally run inside a document-gesture claim, so the open-gesture refusal covers it; three tool areas (polygon click, single row or column marquee, rectangular selection) continue a drag even when the claim is refused, so a drag that outlives the claim that blocked it can leave a preview behind a permitted switch. Losing the claim must abort the drag (open follow-up) |
| pending precomputed filter result                                   | `filters/precomputed-filter-result.ts`                                       | keep global: content-addressed (algorithm, params, size and exact input bytes), so a cross-document hit equals what the processor would compute                                                                                                                                                                                                                                                                 |
| last export marker                                                  | `contexts/useFile.tsx`                                                       | removed in PEWORK-620: nothing read it                                                                                                                                                                                                                                                                                                                                                                          |
| autosave                                                            | `contexts/autosave-storage.ts`                                               | single fixed key `current`; needs one record per session id                                                                                                                                                                                                                                                                                                                                                     |
| export memory policy                                                | `contexts/export-memory-gate.ts` `activePolicy`                              | workspace-wide, shared budget                                                                                                                                                                                                                                                                                                                                                                                   |
| render telemetry                                                    | `contexts/render-telemetry.ts`                                               | workspace-wide, tag records with the session id                                                                                                                                                                                                                                                                                                                                                                 |
| decoded selection-mask cache, text raster cache, FFT and LUT caches | `util/`, `tools/text.ts`                                                     | keep global; they are content-addressed and hold no document identity                                                                                                                                                                                                                                                                                                                                           |
| asset registry                                                      | `contexts/asset-registry.ts`                                                 | keep one registry; it is keyed by document id, so the session id is the document id                                                                                                                                                                                                                                                                                                                             |

The content-keyed caches (`util/selection-mask.ts` decoded masks, the selection outline cache in `hooks/useSelectionAnts.ts`, text raster, FFT and LUT caches) hold no document identity and stay global. The list was built by grepping module-level mutable state and is not proven complete; slice 2 must repeat the search before scoping.

## Lifecycle

States: `opening` -> `active` or `background` -> `closing` -> `closed`. A session id is never reused.

1. **Open.** Allocate a new session id and register it before any async work starts. An import runs against
   a data token captured at open. If the user switches away while it runs, the import still completes into
   its own session. A closed session refuses the result.
2. **Activate.** Increment the activation epoch. Swap per-session state into the store. Canvas publication
   takes a presentation token, so a render begun in A before A -> B -> A is refused after the round trip.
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
