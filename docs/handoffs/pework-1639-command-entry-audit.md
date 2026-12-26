# Document command entry audit

PEWORK-1639 covers the command-entry census for PEDEC-50. Public source examined at
`4f811c188d0d3de55b1df45dab21ce605f4188a6`. This is a source and test-design handoff.
The changes in this PR are documentation only.

Status after the audit: finding 1 (New before resize) is fixed by PEWORK-1660, which refuses New in the
app and in the layer command before the import revision, the resize and the preview clear while a History
replay has not painted; the other findings and the routing below remain open work.

## Findings

1. **New lacks an early pending-replay refusal.** After a shell check and a size check,
   setBlankImage in useApp increments the import revision and resizes the live canvas.
   It then calls createBlankLayer. The replacement path in useLayer clears the preview ref,
   dispatches REPLACE_DOCUMENT and requests presentation. The pending History replay guard
   for REPLACE_DOCUMENT is conditional on retainOutgoing. Ordinary New does not set it, so
   the existing guard does not prevent replacement during unpublished replay. Adding only a
   downstream refusal would still leave the earlier side effects. A controlled execution of
   the exact blank-command functions confirmed revision advancement and resize before injected
   downstream refusal, and zero effects in the shell. This was an ordering probe, with no
   mounted reproduction of replacement or browser pixel loss.
2. **A refused replacement can still overtake Add Photo.** Desktop and drawer Open/New, file drop,
   and Recover call noteDocumentRequest before confirmation returns. SecondPhotoProvider checks
   that counter before publication. A declined or refused competing attempt can therefore make
   the Add result stale. The open lane has a separate latest-file policy. Acquire foreground
   authority before either counter or the picker resolver changes. Preserve decoded-result
   custody through publishUpload or the explicit drop claim's finally.
3. **Accepted-state protection is later than command admission.** store-workspace.switchTo
   changes the choice and may return the preparing reservation before testing eligibility.
   closePhoto changes the choice before its busy test and awaits the decision without an exclusive
   foreground owner. StoreContext refuses a switch that would leave a live document with pending
   replay. publishLive detects the refusal and the registry transaction rolls back. That prevents
   false acceptance, while earlier admission and custody effects remain possible.
4. **A refused key can still abort another command.** The keyboard provider blocks mutating
   shortcuts during a gesture, but a matching shortcut calls cancelDocumentOperation. goToTool
   can also discard a gallery draft or cancel a transferred operation. Under PEDEC-50 an
   unrelated busy command should refuse without aborting the current owner. Preserve explicit
   cancellation as a separate action.

## Entry and ownership map

First effect means a change to request identity, ownership, a resource, or accepted state.
Dismissing a menu, stopping browser file navigation, and showing a refusal are UI effects that
may still happen on refusal.

| Entry and authoritative call                                                                                                   | Existing guard and first effect                                                                                                                                                                                                                                                                                                                | Owner boundary to qualify                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop File > Open and drawer Open through DesktopHeader / MobileMenuDrawer                                                   | Note replacement, ask, then openLoadImageDialog. FileProvider refuses a shell or missing input host. A new request can settle a waiting picker. Each picker input owns its events; approval and publishUpload recheck acceptance and retain the decoded claim.                                                                                 | Acquire before note/confirmation, shared across surfaces. Preserve picker identity, null/cancel settlement and physical decode drain.                                                                                                                                     |
| Desktop File > New and drawer New                                                                                              | Note replacement, confirm, then openNewImageDialog installs its resolver. Its slot refuses duplicate New and shell, then setBlankImage performs the resize-first path described above.                                                                                                                                                         | Acquire before note/confirmation through dialog completion. At the direct blank-command boundary, validate the owner before revision, dimensions, preview or layer creation.                                                                                              |
| Empty editor and first-run chooser through useImageChooser                                                                     | Preset directly calls setBlankImage. Custom and Open acquire a controller-local busy ref and capture import revision. These controls are limited to an empty editor; Custom and Open still rely on FileProvider and their invocation's late checks. App has a separate test-only starter.                                                      | Reuse the same action entry for Open, preset and Custom. Preserve the local busy UI and startup behavior.                                                                                                                                                                 |
| Editor file drop through Main.handleDrop                                                                                       | Shell refusal before note, approval and decode; decodeForOpen owns the lane through replace and releases in finally.                                                                                                                                                                                                                           | Share ordinary Open entry despite bypassing menu/picker handlers. A busy drop must not note, prompt, enqueue or decode.                                                                                                                                                   |
| Add Photo through SecondPhotoProvider                                                                                          | Local picker flag and shell/live check precede click. Selected file reserves through the second-photo gate before decoding; current document, activation epoch, request count and import revision are rechecked before addPhoto. Core rejects pending replay, inconsistent live identity and duplicate IDs before replace.                     | Foreground owner spans picker and accepted Add. Keep physical reservation and all stale/drain checks; the local busy flag and byte gate have distinct roles. Keep default-off.                                                                                            |
| Recover through AutoSaveContext.recoverFromAutosave                                                                            | Checks offer/recovery ref/shell, notes replacement and awaits confirmation before setting its recovering ref or reading storage. PSD decode and replace have later checks. Dismiss refuses during recovery and protects the record by identity.                                                                                                | Acquire before note, confirmation and IDB read. Refusal preserves offer and copy. Already-materialized immutable storage writes retain their existing custody.                                                                                                            |
| Carousel pointer/key activation and direct workspace.switchTo                                                                  | Both converge on switchTo while a photo is live. It can change choice and release preparation before validation; stage and publication recheck liveness. Store refuses leaving live pending replay. After accepted switch a separate reservation follows presentation.                                                                         | Acquire before choice, release or allocation. Close's internal neighbour switch uses the current owner. PEWORK-1635 tests held prepare and paint.                                                                                                                         |
| Carousel activation from shell through activateFromShell                                                                       | Requires actual shell and parked target, reserves, sets its local activation marker and stages. publishFromEmpty requires the marker. Store's pending-replay refusal for a departing live document does not apply to a real shell.                                                                                                             | Test as shell-to-live admission. Do not invent a pending live replay in the shell or block the current owner at its own publisher.                                                                                                                                        |
| Ordinary Close/Discard and retry through WorkspaceCarousel.close / closePhoto                                                  | UI records displayed loss and rechecks fresh dirty state. Core awaits decide, rechecks active/parked token, then does parked release, last-photo close or admitted neighbour switch. A parked release intentionally acts on its own lifetime.                                                                                                  | Acquire before decision/choice mutation. Ordinary close remains immediate with named consent. A held decision is a harness; owner-delegated Save belongs on routes that actually offer it. Route first-wins to PEWORK-1634 and fresh discard wording to PEWORK-1616/1622. |
| Explicit Close without opening another photo through closeAlone / closeActiveWithoutNeighbor                                   | Revalidates exact live document and dirty/crop wording. Core refuses busy or pending replay before park/release and prepares no neighbour.                                                                                                                                                                                                     | Keep the explicit recovery route and its no-new-surface property. Refusal preserves the offer and parked survivor.                                                                                                                                                        |
| Direct registry/store and provider reconciliation through adoptLive, workspace.openActive/update/commit, StoreContext.dispatch | First-photo adoption and active-slot reconciliation run from the provider layout effect after store acceptance. The returned registry exposes structural methods, and adoptLive checks shell/slice; neither is general public command admission. Store checks parked IDs, live eligibility and replay at publish.                              | Inventory callers before tightening the interface. Preserve owner-authorized post-accept reconciliation. Method visibility alone does not demonstrate a user-visible bypass.                                                                                              |
| Document edits from menu, keyboard and pointer through DesktopHeader, AppKeyboardShortcuts, useKeyboardEvents and DrawToolArea | Keyboard checks the gesture before callback but can cancel a transferred operation. Brush rejects a failed claim before stroke refs and selection capture. Direct History calls reach resetHistoryTo, where pending Text preflight precedes later replay checks. Context/layer functions can be called without either key or pointer entrance. | Refuse at the authoritative mutation call and validate owner at append. Passive navigation remains responsive. Reuse PEWORK-624 for rejected pointer claims, PEWORK-1631 for History/Text and PEWORK-1633 for abort-free refusal.                                         |

## Patch and test routing

1. **New before resize** is a distinct first slice for the current workspace writer. Mount the
   existing StoreProvider with a visible accepted image. Hold an unpublished replay, invoke direct
   New at a different size, and also exercise the menu's post-confirm continuation. Spy on import
   revision, both canvas dimensions, preview identity, dispatch and history. Refusal must precede
   writes and must preserve the replay and its last accepted presentation. Release the barrier
   and verify fresh New publishes once. Inject a final store refusal after approval to verify
   live presentation remains intact. Preserve preset, duplicate New, shell and cancel controls.
2. **Open/New/Add/Recover at request time** stays with the existing workspace/FileProvider writers
   and PEWORK-1630 for ordinary decode. Hold one foreground owner and issue all conflicting
   commands through real entry handlers. Assert no new counter/resolver mutation, prompt, read,
   enqueue or decode; the first command remains eligible and settles once. Exercise unmount
   and stale owner release. The heavy producer can outlive logical cancellation; do not
   release its charge on the strength of the foreground refusal.
3. **Switch, close and replay** reuse PEWORK-1634/1635 and PEWORK-1500. For a live document with
   provisional History, assert no new reservation, decision or staging on ordinary switch and
   active close. A real shell cannot have that live provisional state. For user-requested
   close of an unrelated parked photo, initially defer under PEDEC-50 unless disjoint release
   custody is verified. Explicit pressure close already guards replay before park. If the neighbour
   was accepted and releasing the departing photo fails, retain that photo's parked session.
4. **Edit paths** reuse PEWORK-1461 paste custody, PEWORK-624 and PEWORK-1631/1633. Add a direct/menu
   assertion with a competing lifecycle owner. Refusal must precede tool/selection/preview/history
   mutation and must not invoke that owner's abort. Retain authorized append and explicit cancel controls.

PEWORK-1500's integrating commit is contained in the source pin. Preserve its accepted-store
check, rollback and post-accept view error behavior. PEWORK-1461 and PEWORK-624 cover paste
custody and pointer claim refusal; this map routes missing command-entry assertions without
duplicating their work.

## Verification

- Checked ordered guards and first effects against the pin for 15 paths.
- Ran 30 existing tests across the five open decode lane (model, fault-model, custody-faults)
  and document gesture (core, fanout) suites using exact files from the pin.
- Ran the isolated blank-command ordering probe with instrumented canvas and downstream refusal.
  Mounted acceptance, native browser behavior and 12/25 MP qualification remain open.
