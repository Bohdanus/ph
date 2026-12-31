# Pending work across document commands

PEWORK-1983 proposes how PEDEC-50 should handle work that the user has started but that History has
yet to accept. The source baseline is public main `654f8a06baa7d2e368772fea04577d1364734c20`.
The decisions below are for review by the PEWORK-1672 integrator and product owner.

## Current behavior

- The [Workspace transition predicate](../src/contexts/WorkspaceContext.tsx) checks composing Text,
  document gestures, foreground admission, Gallery drafts, layer work, pending Text, previews and
  selection drafts. It has no explicit Crop draft check. Accepted History presentation has its own
  check at the applicable [Workspace command](../src/contexts/store-workspace.ts).
- The [replacement guard](../src/contexts/UnsavedChangesContext.tsx) reads accepted dirty state,
  pending Text and previews. Its approval comparison includes document identity and revision, History,
  the Text args and preview entries. [The unload predicate](../src/util/document-dirty.ts) also checks
  dirty parked slices, including when there is no active photo. Neither predicate directly identifies
  changes to a settled Crop draft.
- The [carousel's named pressure-close route](../src/components/PhotoCarousel/WorkspaceCarousel.tsx)
  can warn about a pending Crop or dirty active photo after a neighbor could not open. Its click
  rechecks the live document ID and whether each kind of loss was named. A changed Crop of the same
  kind can still satisfy that Boolean comparison. [The Store command](../src/contexts/store-workspace.ts)
  must accept the shell transition before retiring the exact target. A failed release keeps its
  existing retry semantics.
- [Save](../src/contexts/useFile.tsx) acquires physical admission and binds output and acknowledgement
  to the dialog's document and accepted state. [Autosave](../src/contexts/AutoSaveContext.tsx) excludes
  provisional History. Neither observation establishes that a transient draft was saved or restored.

## Proposed command policies

Apply the rows together when several facts are true. For example, approving the loss of a draft does
not approve the loss of committed changes that appeared after the prompt. Semantic admission and
physical custody remain independent checks. A parked target has its own accepted state, while shared
physical work can still refuse a request against it.

| Observed work                               | Switch or park                                           | Additive New or Open                                      | Destructive replacement or drop                                                   | Ordinary Close                                  | Named pressure close                                              | Unload                                                                      | Save                                                                                                      | Autosave                                                       |
| ------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Clean photo, empty guide or no draft        | Preserve accepted state                                  | Admit without asking to save, subject to normal admission | Existing clean replacement                                                        | Existing clean close                            | Existing named route                                              | No warning unless another photo has work at risk                            | Save accepted state                                                                                       | Use the accepted snapshot                                      |
| Meaningful Crop rectangle, angle or trim    | Defer until Apply or Cancel                              | Defer without a Save prompt                               | Confirm loss of this exact draft after any gesture settles                        | Defer until Apply or Cancel                     | Allow only through the named loss route with exact draft approval | Ask the owner whether to warn for a standalone draft                        | Use an existing explicit Apply before Save, or keep the draft and clearly report the accepted-only export | Use the accepted snapshot                                      |
| Unapplied Text with no IME composition      | Defer until Apply or Cancel                              | Defer without a Save prompt                               | Keep existing discard protection and bind it to this exact draft                  | Defer until Apply or Cancel                     | Use only an already supported named discard; defer otherwise      | Preserve existing pending-Text warning                                      | Clear the draft only after an explicit or already authorized delegated flush is accepted                  | Use the accepted snapshot                                      |
| Active IME composition or in-flight gesture | Defer                                                    | Defer without a Save prompt                               | Wait for actual settle or explicit cancellation before consent and preparation    | Defer actions that conflict                     | Defer conflicting close and cleanup until physical settlement     | Preserve existing warning for known work at risk                            | Defer until safe capture                                                                                  | A previously pinned immutable write may finish                 |
| Unapplied preview or nonempty Gallery draft | Defer until Apply or Cancel                              | Defer without a Save prompt                               | Confirm loss of the exact settled preview or draft                                | Defer until Apply or Cancel                     | Name the exact work via an existing discard route or defer        | Preserve existing preview warning; decide draft-only warning with the owner | Use accepted pixels or an already authorized flush; never silently consume a draft                        | Use accepted pixels                                            |
| Uncommitted selection draft                 | Defer until settled or cancelled                         | Defer without a Save prompt                               | Confirm loss if the accepted policy treats the settled draft as discardable       | Defer while the draft is pending                | Defer unless the named route explicitly covers its loss           | Decide draft-only warning with the owner                                    | Use the accepted selection and pixels                                                                     | Use accepted state                                             |
| Committed dirty active or parked photo      | Preserve exact accepted state and resources when parking | Admit without a Save prompt and retain the dirty photo    | Existing explicit discard for the exact target, leaving other dirty photos intact | Existing exact discard or cancel for the target | Existing named discard with fresh target facts                    | Preserve warning if any accepted photo is dirty                             | Acknowledge only the saved document version                                                               | Capture the exact accepted version and keep other photos' work |

A Crop guide with no intended effect needs no approval. Determine that from the same normalized frame,
angle, and trim semantics used by [Crop Apply](../src/tools/crop-commit.ts), including a full-frame
crop whose trim would actually remove retained pixels. A dirty flag reports accepted work. It stays
separate from draft meaning. A producer with no user work at risk can make a command busy without
being an unload-warning reason. An unload warning can request the browser's prompt; it cannot await
an edit or guarantee that the browser shows the prompt.

## Shared observation and acceptance

Use the existing editor lifetime, semantic commands and accepted observations. Keep one immutable
value snapshot per decision. Include the exact document lifetime and accepted version, History
position and branch, dirty facts for the named target, and small tool-projected draft facts with an
identity or revision that changes on a meaningful edit. A parked photo supplies its accepted slice;
only the live photo supplies live tool facts. Copy values used for consent. Keep pixel backing,
mutable refs and live registry records with their current owner.

At command time, select the exact target, read its facts, and apply the command's decision from the
table. If confirmation is needed, bind it to the relevant accepted and draft versions and to the loss
it names. Revalidate under the existing owner before acceptance. A changed rectangle, angle, trim,
Text content or relevant selection invalidates old consent. A harmless view change does not. After a
failed Open, the same accepted document and the same draft remain available for retry. A change of
document lifetime invalidates prior consent even if navigation returns to a matching displayed ID.

Explicit Apply and a delegated flush are separate cases. A parent command that is refused before
admission does not flush. Where policy already permits a delegated flush, its accepted edit becomes
the new checkpoint even if later preparation of the parent fails. Keep a refused draft and preserve
the parent's refusal. A genuine accepted no-op makes no extra History row. These rules follow the
existing accepted-result migration in PEWORK-1978 and PEWORK-1984.

## Migration and review

1. PEWORK-1875 reuses the [mounted Crop draft witnesses](../src/contexts/__tests__/workspace-crop-draft.open-defect.test.tsx).
   Cover an empty guide, a meaningful change at the same History position, changed angle or trim after
   approval, refusal preserving Crop, named pressure close, and Apply or Cancel followed by fresh Switch.
2. PEWORK-1647 and PEWORK-1774 reuse the existing replacement and additive fixtures. Cover failed
   replacement, stale approval, Text composition, a cleared draft, active and parked dirty state, and
   successful Add without a Save prompt after settlement. PEWORK-1672 owns the lower acceptance check.
3. Keep the Save and autosave checks with their existing owners. Exercise an accepted flush followed
   by parent failure, a refused flush, saved-version acknowledgement after A to B to A, and immutable
   autosave that continues through a later switch without consuming a draft.

Owner review should settle warnings for transient-only Crop, Gallery and selection drafts, and when
the Save surface may offer an accepted-only export with a visible draft. This proposal keeps those
choices open and leaves Add Photo activation to the existing release decision.
